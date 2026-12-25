/**
 * Portable workspace export, format version 2 (M18.02.2, #1226). Version 1 documents still
 * validate and restore; see `PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS` and
 * `upgradePortableWorkspaceContent`.
 *
 * A portable export is the requester's own view of one workspace as a
 * self-contained JSON document: stable IDs, timestamps, authors, audience
 * links, task/attempt relationships and content-ref metadata, restorable into a
 * clean environment by `@adea-ai/db`'s `importPortableWorkspace`. This module is
 * the contract only. It is pure (no I/O, no crypto) so the web client, desktop
 * shell and server share one validator; the database builder, importer and
 * content digest live in `@adea-ai/db`.
 *
 * What the format deliberately does NOT carry, and why, is declared in
 * `PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS` and travels inside every document so a
 * reader can tell an absent family from a withheld one:
 *
 * - credentials of any kind (sessions, invitation tokens and emails, identity
 *   bindings, runtime node keys, exchange credentials, desktop authorization);
 * - synchronized ciphertext and its keys (#193) and transient remote envelopes
 *   (#189): the export never holds material a reader could decrypt;
 * - local-authority content bodies: a content ref travels as metadata only;
 * - content keys: a sealed message body or name travels as its ciphertext and binding,
 *   which only a session the workspace's primary device approved can open;
 * - artifact bytes, storage locators, provenance and runtime or harness
 *   references: version 2 carries each readable artifact's metadata and the
 *   message links to it, never the bytes or where they are kept. A restore
 *   reports every artifact as not restored, since its bytes did not travel;
 * - native checkpoints, native session files, runtime node bindings and
 *   execution references: runtime state is not portable, so the attempt list
 *   stays in version 1 but an export leaves it empty.
 *
 * Audience is enforced when the document is built, not here: a validator can
 * only prove that the document is internally consistent (closed references, no
 * unknown fields, no withheld placeholders with values), not who was allowed to
 * read it. Records outside the requester's audience are simply absent, and
 * links to them are cleared to null, so a document never names a hidden record.
 */
import {
  isMessageBodyStatus,
  isSealedMessageBody,
  type MessageBodyStatus,
  type SealedMessageBody,
} from './index'
import { isSealedText, parseSealedText, storableText, type SealedTextField } from './sealed-text'
import {
  TASK_FOLLOW_UP_LIMIT,
  TASK_FOLLOW_UP_TITLE_LIMIT,
  type TaskFollowUp,
} from './task-follow-up'

export const PORTABLE_WORKSPACE_EXPORT_FORMAT = 'adea.portable-workspace-export' as const
export const PORTABLE_WORKSPACE_EXPORT_FORMAT_VERSION = 2 as const
/** Documents written before artifact metadata and body availability travelled. Still restorable. */
export const PORTABLE_WORKSPACE_EXPORT_V1_FORMAT_VERSION = 1 as const

/** Bounds per family. A workspace above a bound fails the export closed rather than truncating. */
/**
 * The ledger classes whose data lives outside this document and outside any destination that
 * lacks their port: artifact bytes and locations (#86), native runtime state, replica ciphertext
 * (#193), transient remote envelopes and control-plane identifiers. An import reports each class of
 * this set that the bundle withholds as an unavailable external domain. A bundle naming a class
 * outside the version-1 ledger is refused, so an unknown domain never passes silently.
 */
export const PORTABLE_EXTERNAL_DOMAIN_CLASSES = [
  'artifact_bytes_and_locations',
  'control_plane_identifiers',
  'e2e_ciphertext_replicas',
  'remote_content_envelopes',
  'runtime_execution_state',
] as const

export const PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS = 10_000
export const PORTABLE_WORKSPACE_EXPORT_MAX_MESSAGE_TEXT_LENGTH = 100_000
/** A rejected bundle reports at most this many issues; the check stops at the last one. */
export const PORTABLE_WORKSPACE_EXPORT_MAX_ISSUES = 100
export { PORTABLE_WORKSPACE_EXPORT_MAX_BYTES } from './portable-export-limits'

const portableJsonTextEncoder = new TextEncoder()

function jsonStringUtf8ByteLength(value: string): number {
  // Count the encoded JSON string so quotes, escapes, surrogate pairs and UTF-8
  // multibyte characters match JSON.stringify without serializing the document.
  return portableJsonTextEncoder.encode(JSON.stringify(value)).byteLength
}

/**
 * Count the compact JSON UTF-8 bytes for portable JSON values without creating
 * one serialized string for the full value. This mirrors JSON.stringify for
 * the plain JSON data used by the portable export contract.
 */
export function portableJsonUtf8ByteLength(value: unknown): number {
  if (value === null) return 4

  switch (typeof value) {
    case 'string':
      return jsonStringUtf8ByteLength(value)
    case 'boolean':
      return value ? 4 : 5
    case 'number':
      return Number.isFinite(value)
        ? portableJsonTextEncoder.encode(JSON.stringify(value)).byteLength
        : 4 // JSON.stringify serializes non-finite numbers as null.
    case 'object': {
      if (Array.isArray(value)) {
        let bytes = 2 // []
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) bytes += 1
          bytes += portableJsonUtf8ByteLength(value[index])
        }
        return bytes
      }

      const entries = Object.entries(value as Record<string, unknown>).filter(
        ([, item]) => item !== undefined
      )
      let bytes = 2 // {}
      for (let index = 0; index < entries.length; index += 1) {
        if (index > 0) bytes += 1
        const [key, item] = entries[index]!
        bytes += jsonStringUtf8ByteLength(key) + 1 + portableJsonUtf8ByteLength(item)
      }
      return bytes
    }
    default:
      throw new TypeError('Portable JSON byte length requires a JSON value')
  }
}

export const portableExportTreatments = [
  'deferred',
  'excluded',
  'metadata_only',
  'withheld',
] as const
export type PortableExportTreatment = (typeof portableExportTreatments)[number]

export type PortableExportExclusion = Readonly<{
  authority: string
  class: string
  reason: string
  treatment: PortableExportTreatment
}>

/**
 * The exclusion ledger every version-1 document carries verbatim. It names
 * classes, never counts: a count for a withheld class would disclose that
 * private-audience records exist. It is frozen: its wording, including the
 * retired product name, is part of the version-1 format.
 */
export const PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS: readonly PortableExportExclusion[] =
  Object.freeze([
    {
      authority: 'workspace',
      class: 'authority_grants',
      reason:
        'Workspace memberships and roles are authority, not content, and are never exported. The importer becomes the owner of the restored workspace. Project member lists travel as listed but confer no access until a workspace membership exists. Group audience, enlistment and sharing grants and group admissions with their join points are authority too: a group travels with the participants in force and the history its requester could read, and a restore admits those participants afresh.',
      treatment: 'excluded',
    },
    {
      authority: 'identity',
      class: 'credentials',
      reason:
        'Sessions, identity bindings, invitation tokens and emails, runtime node signing and command-encryption keys, exchange credentials, challenges and desktop authorization material never leave their authority.',
      treatment: 'excluded',
    },
    {
      authority: 'agent_hq_e2ee_sync (#193)',
      class: 'e2e_ciphertext_replicas',
      reason:
        'Content replica ciphertext and content key envelopes need ContentSyncDevice keys that this export does not carry; synchronized-history portability belongs to #193.',
      treatment: 'excluded',
    },
    {
      authority: 'local_authority',
      class: 'local_authority_bodies',
      reason:
        'Content ref bodies exist only in the local authority. The export carries digest, sensitivity, synchronization policy and body state, never the body.',
      treatment: 'metadata_only',
    },
    {
      authority: 'artifact_store (#86)',
      class: 'artifact_bytes_and_locations',
      reason:
        'Artifact bytes, storage locations, runtime node and external harness references and message or task artifact links wait for Agent HQ object storage promotion (#86).',
      treatment: 'deferred',
    },
    {
      authority: 'remote_content (#189)',
      class: 'remote_content_envelopes',
      reason:
        'RemoteContentEnvelope command and result ciphertext is transient execution transport, not conversation history.',
      treatment: 'excluded',
    },
    {
      authority: 'runtime_node',
      class: 'runtime_execution_state',
      reason:
        'Native sessions, checkpoints, execution and external session references and runtime node bindings are not portable. Only cloud-location execution attempts are recorded.',
      treatment: 'excluded',
    },
    {
      authority: 'agent',
      class: 'agent_private_context',
      reason:
        'Private Agent context, memory and presentation assets are hidden context and are never exported to a conversation participant.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace',
      class: 'derived_and_personal_state',
      reason:
        'Durable event log, delivery state, read state, authorization audit records and lead turn state are derived or personal. Destinations rebuild them; they are not restored.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'job_effect_approval_evidence',
      reason:
        'Job, effect and approval evidence is retained under the retention and cleanup gates owned by #1221 and is not restored by this format version.',
      treatment: 'excluded',
    },
    {
      authority: 'control_plane',
      class: 'control_plane_identifiers',
      reason:
        'Control Plane scope identifiers are external ownership markers. The restored workspace receives its own scope identifiers.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'archived_channels',
      reason:
        'Archived channels are not served by the canonical message readers, so the export does not include them. Their history stays in the product; an archive export belongs to retention (#1221).',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'archived_projects',
      reason:
        'Archived projects are not served by the canonical project readers. The export omits them with their channels, tasks and content references, and a project archived during an export denies it. Their history stays in the product; an archive export belongs to retention (#1221).',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'soft_deleted_records',
      reason:
        'Soft-deleted projects and records pending retention are not exported. Permanent deletion and retention belong to #1221.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace',
      class: 'audience_withheld',
      reason:
        'Records outside the requester audience (participant-only channels, members-only projects) are omitted and links to them are cleared to null. Counts are not disclosed.',
      treatment: 'withheld',
    },
  ] satisfies PortableExportExclusion[])

/**
 * The exclusion ledger every version-2 document carries verbatim. Like version 1 it names
 * classes, never counts. It differs from version 1 in three places: artifact metadata now
 * travels (`artifact_bytes_and_locations` is `metadata_only`), content ref bodies state their
 * availability when the export was taken, and the wording no longer names retired products or
 * the closed object-storage issue.
 */
export const PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS: readonly PortableExportExclusion[] =
  Object.freeze([
    {
      authority: 'workspace',
      class: 'authority_grants',
      reason:
        'Workspace memberships and roles are authority, not content, and are never exported. The importer becomes the owner of the restored workspace. Project member lists travel as listed but confer no access until a workspace membership exists. Group audience, enlistment and sharing grants, group admissions with their join points, and artifact reference grants that share an artifact with another workspace are authority too: a group travels with the participants in force and the history its requester could read, a restore admits those participants afresh, and no artifact is shared again by a restore.',
      treatment: 'excluded',
    },
    {
      authority: 'identity',
      class: 'credentials',
      reason:
        'Sessions, identity bindings, invitation tokens and emails, runtime node signing and command-encryption keys, exchange credentials, challenges, desktop authorization material and provider keys never leave their authority.',
      treatment: 'excluded',
    },
    {
      authority: 'device_sync',
      class: 'e2e_ciphertext_replicas',
      reason:
        'Synchronized replica ciphertext and content key envelopes need device keys that this export does not carry. A sealed message body travels as its ciphertext and binding only.',
      treatment: 'excluded',
    },
    {
      authority: 'local_authority',
      class: 'local_authority_bodies',
      reason:
        'Content ref bodies exist only in the local authority. The export carries digest, sensitivity, synchronization policy, body state and the body availability recorded when the export was taken (available, offline, missing or deleted), never the body. A restore holds no body, so every body that was not deleted is missing in the destination until its source device supplies it.',
      treatment: 'metadata_only',
    },
    {
      authority: 'artifact_location',
      class: 'artifact_bytes_and_locations',
      reason:
        "Artifact bytes, storage locators, provenance, execution references and runtime node and external harness references stay where the artifact is kept. The export carries each readable artifact's name, media type, size, checksum, sensitivity, retention, location kind and the availability recorded when the export was taken, and the message links to it. A restore writes no artifact, so it reports each one as not restored.",
      treatment: 'metadata_only',
    },
    {
      authority: 'remote_content',
      class: 'remote_content_envelopes',
      reason:
        'Remote command and result ciphertext is transient execution transport, not conversation history.',
      treatment: 'excluded',
    },
    {
      authority: 'runtime_node',
      class: 'runtime_execution_state',
      reason:
        'Native sessions, checkpoints, execution and external session references and runtime node bindings are not portable. Only cloud-location execution attempts are recorded.',
      treatment: 'excluded',
    },
    {
      authority: 'agent',
      class: 'agent_private_context',
      reason:
        'Private Agent context, memory and presentation assets are hidden context and are never exported to a conversation participant.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace',
      class: 'derived_and_personal_state',
      reason:
        'Durable event log, delivery state, read state, authorization audit records and lead turn state are derived or personal. Destinations rebuild them; they are not restored.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'job_effect_approval_evidence',
      reason:
        'Job, effect and approval evidence is retained under the retention and cleanup gates owned by #1221 and is not restored by this format version.',
      treatment: 'excluded',
    },
    {
      authority: 'control_plane',
      class: 'control_plane_identifiers',
      reason:
        'Control Plane scope identifiers are external ownership markers. The restored workspace receives its own scope identifiers.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'archived_channels',
      reason:
        'Archived channels are not served by the canonical message readers, so the export does not include them. Their history stays in the product; an archive export belongs to retention (#1221).',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'archived_projects',
      reason:
        'Archived projects are not served by the canonical project readers. The export omits them with their channels, tasks, content references and artifacts, and a project archived during an export denies it. Their history stays in the product; an archive export belongs to retention (#1221).',
      treatment: 'excluded',
    },
    {
      authority: 'workspace (#1221)',
      class: 'soft_deleted_records',
      reason:
        'Soft-deleted projects, deleted artifacts and records pending retention are not exported, and links to them are cleared. Permanent deletion and retention belong to #1221.',
      treatment: 'excluded',
    },
    {
      authority: 'workspace',
      class: 'audience_withheld',
      reason:
        'Records outside the requester audience (participant-only channels, members-only projects and their artifacts) are omitted and links to them are cleared to null or dropped. Counts are not disclosed.',
      treatment: 'withheld',
    },
  ] satisfies PortableExportExclusion[])

export const portableWorkspaceRoles = ['admin', 'member', 'owner'] as const
export type PortableWorkspaceRole = (typeof portableWorkspaceRoles)[number]

export type PortableWorkspace = Readonly<{
  accent: 'amber' | 'blue' | 'cyan' | 'green' | 'pink' | 'violet' | null
  createdAt: string
  logoKind: 'box' | 'emoji' | 'home' | 'icon' | 'monogram'
  logoValue: string | null
  name: string
  scene: 'home' | 'work'
  updatedAt: string
  version: number
  workspaceId: string
}>

/**
 * A referenced user's display name is an export-time snapshot for rendering and digest verification.
 * Identity is the ID; import requires that ID to exist and never rewrites the destination profile.
 * Later exports use the destination's then-current display name.
 */
export type PortableUser = Readonly<{ displayName: string | null; userId: string }>

export type PortableProjectMember = Readonly<{ role: 'editor' | 'viewer'; userId: string }>

export type PortableProject = Readonly<{
  createdAt: string
  iconKey: string
  lifecycleState: 'active' | 'archived'
  members: readonly PortableProjectMember[]
  name: string
  projectId: string
  sortOrder: number
  sourceKind: 'none' | 'repository'
  updatedAt: string
  visibility: 'members' | 'workspace'
}>

/** An Agent's identity and profile pin. Presentation assets, runtime bindings and private context are excluded. */
export type PortableAgent = Readonly<{
  agentId: string
  createdAt: string
  isWorkspaceLead: boolean
  lifecycleState: 'active' | 'archived' | 'configuration_error' | 'draft'
  name: string
  profileId: string
  profileRevision: number
  profileState: 'available' | 'deprecated' | 'missing'
  profileVersion: string
  projectId: string | null
  revision: number
  roleSummary: string | null
  updatedAt: string
}>

export type PortableParticipant =
  | Readonly<{ kind: 'user'; userId: string }>
  | Readonly<{ agentId: string; kind: 'agent' }>

export type PortableChannel = Readonly<{
  agentId: string | null
  channelId: string
  createdAt: string
  isPrimaryProjectChannel: boolean
  kind: 'direct_agent' | 'group' | 'project'
  lifecycleState: 'active' | 'archived'
  participants: readonly PortableParticipant[]
  projectId: string | null
  sortOrder: number
  taskId: string | null
  title: string
  updatedAt: string
  version: number
  visibility: 'participants' | 'workspace'
}>

export type PortableMessageSender =
  | Readonly<{ kind: 'user'; userId: string }>
  | Readonly<{ agentId: string; kind: 'agent' }>
  | Readonly<{ kind: 'system'; systemId: string }>

/**
 * A message body. `sealed` is a body sealed under the source's content key,
 * carried as ciphertext with its binding; the document never holds a key that
 * opens it. `status` is a status the product recorded, such as a child's
 * terminal state. `content_ref` names a body that lives in the local authority
 * and is never in the document. `deleted` is a tombstone and carries no body at
 * all. There is no plaintext body, so a document that carries one is refused.
 */
export type PortableMessageBody =
  | Readonly<{ kind: 'content_ref'; contentRefId: string }>
  | Readonly<{ kind: 'deleted' }>
  | Readonly<{ kind: 'sealed'; sealed: SealedMessageBody }>
  | Readonly<{ kind: 'status'; status: MessageBodyStatus }>

/**
 * A message. `channelOrder` is its 1-based position in its channel, in conversation order (the
 * source sequence). The document lists messages by channel, then by `channelOrder`, and the
 * validator refuses any other order, so the order is part of the digest and of the restore.
 */
export type PortableMessage = Readonly<{
  /**
   * The exported artifacts this message links to, ascending. A link to an artifact the
   * requester cannot read, or one that was deleted, is dropped. Version 2 only.
   */
  artifactIds: readonly string[]
  body: PortableMessageBody
  channelId: string
  channelOrder: number
  createdAt: string
  deletedAt: string | null
  editedAt: string | null
  mentions: readonly PortableParticipant[]
  messageId: string
  replyToMessageId: string | null
  sender: PortableMessageSender
  taskId: string | null
  threadRootMessageId: string | null
  updatedAt: string
  version: number
}>

/** Where a content ref's body stood when the export was taken. It never travels either way. */
export const portableBodyAvailabilities = ['available', 'deleted', 'missing', 'offline'] as const
export type PortableBodyAvailability = (typeof portableBodyAvailabilities)[number]

/**
 * A content ref's metadata. `bodyState` is `local_authority` while the body
 * exists in the source's local authority (it is never in the document) and
 * `deleted` once the body has been removed. `bodyAvailabilityAtExport` (version 2)
 * says whether the source could serve the body when the export was taken: an
 * `offline` body is pending on a device that was not reachable. A destination
 * always starts without the body, so it reads every undeleted body as missing.
 */
export type PortableContentRef = Readonly<{
  bodyAvailabilityAtExport: PortableBodyAvailability
  bodyState: 'deleted' | 'local_authority'
  contentRefId: string
  contentType: 'message_body' | 'private_field' | 'task_input' | 'task_objective'
  createdAt: string
  digestSha256: string
  keyVersion: number
  messageId: string | null
  revision: number
  schemaVersion: number
  sensitivity: 'restricted' | 'sensitive'
  storagePolicy: 'local_authority'
  /**
   * The format's own spelling: the synchronized policy stays `agent_hq_e2ee_sync` in versions 1
   * and 2 so every reader of those versions accepts every export. Stores call it `adea_e2ee_sync`.
   */
  synchronizationPolicy: 'agent_hq_e2ee_sync' | 'e2e_optional' | 'local_only'
  taskId: string | null
  updatedAt: string
}>

/** A check a task has scheduled, without the lead turn that ran it: that is runtime state. */
export type PortableTaskFollowUp = Omit<TaskFollowUp, 'intentId'>

export type PortableTask = Readonly<{
  agentId: string | null
  channelId: string | null
  createdAt: string
  creatorUserId: string
  /** Left out when there are none, as in every document written before follow-ups travelled. */
  followUps?: readonly PortableTaskFollowUp[]
  kind: 'bug' | 'chore' | 'feature'
  lifecycleState:
    | 'archived'
    | 'cancelled'
    | 'completed'
    | 'created'
    | 'in_progress'
    | 'in_review'
    | 'queued'
  messageId: string | null
  objective: string | null
  objectiveContentRefId: string | null
  priority: 'high' | 'low' | 'normal' | 'urgent'
  projectId: string | null
  taskId: string
  threadRootMessageId: string | null
  title: string
  updatedAt: string
  version: number
}>

export type PortableTaskDependency = Readonly<{ dependsOnTaskId: string; taskId: string }>

/** An execution attempt. Attempts are runtime state: an export leaves the list empty and an import refuses a bundle that carries one. */
export type PortableExecutionAttempt = Readonly<{
  attempt: number
  change: 'authorized_reroute' | 'initial' | 'sticky_retry'
  createdAt: string
  locationKind: 'local_device'
  taskId: string
}>

export const portableArtifactAvailabilities = [
  'available',
  'failed',
  'pending',
  'quarantined',
  'unavailable',
] as const
export const portableArtifactLocationKinds = [
  'external_harness',
  'object_store',
  'runtime_node',
] as const
export const portableArtifactSensitivities = ['restricted', 'sensitive', 'workspace'] as const
export const portableArtifactRetentionPolicies = ['ephemeral', 'retain', 'standard'] as const

/**
 * An artifact's metadata (version 2). The bytes, the storage locator, provenance, execution
 * reference and runtime node or external harness identity never travel; `locationKind` names
 * only the kind of place the bytes are kept. `availabilityAtExport` is the availability the
 * source recorded when the export was taken, so a `pending` artifact on an offline device is
 * stated as pending, not as available. A restore writes no artifact.
 */
export type PortableArtifact = Readonly<{
  agentId: string | null
  artifactId: string
  availabilityAtExport: (typeof portableArtifactAvailabilities)[number]
  checksumSha256: string
  createdAt: string
  filename: string
  locationKind: (typeof portableArtifactLocationKinds)[number]
  mediaType: string
  retentionPolicy: (typeof portableArtifactRetentionPolicies)[number]
  sensitivity: (typeof portableArtifactSensitivities)[number]
  sizeBytes: number
  taskId: string | null
  updatedAt: string
  version: number
}>

export type PortableWorkspaceExportContent = Readonly<{
  agents: readonly PortableAgent[]
  artifacts: readonly PortableArtifact[]
  channels: readonly PortableChannel[]
  contentRefs: readonly PortableContentRef[]
  executionAttempts: readonly PortableExecutionAttempt[]
  messages: readonly PortableMessage[]
  projects: readonly PortableProject[]
  taskDependencies: readonly PortableTaskDependency[]
  tasks: readonly PortableTask[]
  users: readonly PortableUser[]
  workspace: PortableWorkspace
}>

/** Version-1 records: no artifact family, no message artifact links, no body availability. */
export type PortableMessageV1 = Omit<PortableMessage, 'artifactIds'>
export type PortableContentRefV1 = Omit<PortableContentRef, 'bodyAvailabilityAtExport'>
export type PortableWorkspaceExportContentV1 = Readonly<
  Omit<PortableWorkspaceExportContent, 'artifacts' | 'contentRefs' | 'messages'> & {
    contentRefs: readonly PortableContentRefV1[]
    messages: readonly PortableMessageV1[]
  }
>

type PortableEnvelope = Readonly<{
  contentDigest: Readonly<{ algorithm: 'sha256'; value: string }>
  exclusions: readonly PortableExportExclusion[]
  exportedAt: string
  exportedBy: Readonly<{ role: PortableWorkspaceRole; userId: string }>
  format: typeof PORTABLE_WORKSPACE_EXPORT_FORMAT
}>

/**
 * A version-2 document, the one an export writes. `contentDigest` is the SHA-256 of the
 * canonical JSON of `content` (see `canonicalPortableJson`); the database layer computes and
 * checks it because this module carries no crypto. Envelope fields (`exportedAt`,
 * `exportedBy`) are not part of the digest, so the same content exported twice has the same
 * digest. The digest is integrity, not authorship: anyone can recompute it, so `exportedBy`
 * is a label and grants nothing on import.
 */
export type PortableWorkspaceExport = PortableEnvelope &
  Readonly<{
    content: PortableWorkspaceExportContent
    formatVersion: typeof PORTABLE_WORKSPACE_EXPORT_FORMAT_VERSION
  }>

/** A version-1 document, written before version 2. It still validates and restores. */
export type PortableWorkspaceExportV1 = PortableEnvelope &
  Readonly<{
    content: PortableWorkspaceExportContentV1
    formatVersion: typeof PORTABLE_WORKSPACE_EXPORT_V1_FORMAT_VERSION
  }>

/** Any document version the validator accepts. */
export type AnyPortableWorkspaceExport = PortableWorkspaceExport | PortableWorkspaceExportV1

export type PortableWorkspaceExportIssueCode =
  | 'closure'
  | 'digest'
  | 'duplicate'
  | 'exclusions'
  | 'format'
  | 'invariant'
  | 'limit'
  | 'missing_field'
  | 'shape'
  | 'unknown_field'
  | 'value'

/** Issues name a path and a rule. They never echo a bundle value, so an error cannot leak content. */
export type PortableWorkspaceExportIssue = Readonly<{
  code: PortableWorkspaceExportIssueCode
  message: string
  path: string
}>

export type PortableWorkspaceExportValidation =
  | Readonly<{ document: AnyPortableWorkspaceExport; ok: true }>
  | Readonly<{ issues: readonly PortableWorkspaceExportIssue[]; ok: false }>

type FieldSpec =
  | Readonly<{ kind: 'bool' }>
  | Readonly<{ kind: 'enum'; nullable?: true; values: readonly string[] }>
  | Readonly<{ kind: 'int'; min: number }>
  | Readonly<{ kind: 'list'; item: FieldSpec; max: number; optional?: true }>
  | Readonly<{ kind: 'literal'; value: number | string }>
  | Readonly<{ kind: 'object'; fields: RecordSpec }>
  | Readonly<{ kind: 'sha256' }>
  | Readonly<{
      kind: 'text'
      max: number
      nonEmpty?: true
      nullable?: true
      /** The record that holds it may keep it sealed for this field (`sealed-text.ts`). */
      sealed?: SealedTextField
    }>
  | Readonly<{ kind: 'timestamp'; nullable?: true; optional?: true }>
  | Readonly<{ kind: 'uuid'; nullable?: true; optional?: true }>
  | Readonly<{ kind: 'variant'; tag: string; variants: Readonly<Record<string, RecordSpec>> }>

type RecordSpec = Readonly<Record<string, FieldSpec>>

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const TEXT_MAX = 500
const MAX_LIST = PORTABLE_WORKSPACE_EXPORT_MAX_RECORDS

const uuid = { kind: 'uuid' } as const
const nullableUuid = { kind: 'uuid', nullable: true } as const
const timestamp = { kind: 'timestamp' } as const
const nullableTimestamp = { kind: 'timestamp', nullable: true } as const
const name = { kind: 'text', max: TEXT_MAX, nonEmpty: true } as const
const nullableText = { kind: 'text', max: TEXT_MAX, nullable: true } as const
const count = { kind: 'int', min: 1 } as const
const nonNegative = { kind: 'int', min: 0 } as const
const sha256 = { kind: 'sha256' } as const

const participantSpec = {
  kind: 'variant',
  tag: 'kind',
  variants: {
    agent: { agentId: uuid, kind: { kind: 'literal', value: 'agent' } },
    user: { kind: { kind: 'literal', value: 'user' }, userId: uuid },
  },
} as const satisfies FieldSpec

const messageSenderSpec = {
  kind: 'variant',
  tag: 'kind',
  variants: {
    agent: { agentId: uuid, kind: { kind: 'literal', value: 'agent' } },
    system: {
      kind: { kind: 'literal', value: 'system' },
      systemId: { kind: 'text', max: 200, nonEmpty: true },
    },
    user: { kind: { kind: 'literal', value: 'user' }, userId: uuid },
  },
} as const satisfies FieldSpec

const messageBodySpec = {
  kind: 'variant',
  tag: 'kind',
  variants: {
    content_ref: { contentRefId: uuid, kind: { kind: 'literal', value: 'content_ref' } },
    deleted: { kind: { kind: 'literal', value: 'deleted' } },
    sealed: {
      kind: { kind: 'literal', value: 'sealed' },
      sealed: {
        kind: 'object',
        fields: {
          ciphertext: { kind: 'text', max: 1_400_000, nonEmpty: true },
          ckv: count,
          field: { kind: 'text', max: 128, nonEmpty: true },
          messageId: { kind: 'text', max: 128, nonEmpty: true },
          nonce: { kind: 'text', max: 16, nonEmpty: true },
          workspaceId: { kind: 'text', max: 128, nonEmpty: true },
        },
      },
    },
    status: {
      kind: { kind: 'literal', value: 'status' },
      status: {
        kind: 'object',
        fields: {
          kind: { kind: 'literal', value: 'lead_child' },
          role: { kind: 'text', max: 256, nonEmpty: true },
          state: { kind: 'enum', values: ['completed', 'failed', 'cancelled'] },
        },
      },
    },
  },
} as const satisfies FieldSpec

const recordSpecs = {
  agents: {
    agentId: uuid,
    createdAt: timestamp,
    isWorkspaceLead: { kind: 'bool' },
    lifecycleState: {
      kind: 'enum',
      // A draft is an agent made from an imported setup that is not enabled yet (adea#443).
      values: ['active', 'archived', 'configuration_error', 'draft'],
    },
    name,
    profileId: { kind: 'text', max: 200, nonEmpty: true },
    profileRevision: nonNegative,
    profileState: { kind: 'enum', values: ['available', 'deprecated', 'missing'] },
    profileVersion: { kind: 'text', max: 200, nonEmpty: true },
    projectId: nullableUuid,
    revision: nonNegative,
    roleSummary: { kind: 'text', max: 2000, nullable: true },
    updatedAt: timestamp,
  },
  channels: {
    agentId: nullableUuid,
    channelId: uuid,
    createdAt: timestamp,
    isPrimaryProjectChannel: { kind: 'bool' },
    kind: { kind: 'enum', values: ['direct_agent', 'group', 'project'] },
    lifecycleState: { kind: 'enum', values: ['active', 'archived'] },
    participants: { kind: 'list', item: participantSpec, max: MAX_LIST },
    projectId: nullableUuid,
    sortOrder: nonNegative,
    taskId: nullableUuid,
    title: { ...name, sealed: 'channel-title' },
    updatedAt: timestamp,
    version: count,
    visibility: { kind: 'enum', values: ['participants', 'workspace'] },
  },
  contentRefs: {
    bodyState: { kind: 'enum', values: ['deleted', 'local_authority'] },
    contentRefId: uuid,
    contentType: {
      kind: 'enum',
      values: ['message_body', 'private_field', 'task_input', 'task_objective'],
    },
    createdAt: timestamp,
    digestSha256: sha256,
    keyVersion: count,
    messageId: nullableUuid,
    revision: count,
    schemaVersion: count,
    sensitivity: { kind: 'enum', values: ['restricted', 'sensitive'] },
    storagePolicy: { kind: 'literal', value: 'local_authority' },
    synchronizationPolicy: {
      kind: 'enum',
      values: ['agent_hq_e2ee_sync', 'e2e_optional', 'local_only'],
    },
    taskId: nullableUuid,
    updatedAt: timestamp,
  },
  executionAttempts: {
    attempt: count,
    change: { kind: 'enum', values: ['authorized_reroute', 'initial', 'sticky_retry'] },
    createdAt: timestamp,
    locationKind: { kind: 'literal', value: 'local_device' },
    taskId: uuid,
  },
  messages: {
    body: messageBodySpec,
    channelId: uuid,
    channelOrder: count,
    createdAt: timestamp,
    deletedAt: nullableTimestamp,
    editedAt: nullableTimestamp,
    mentions: { kind: 'list', item: participantSpec, max: 1000 },
    messageId: uuid,
    replyToMessageId: nullableUuid,
    sender: messageSenderSpec,
    taskId: nullableUuid,
    threadRootMessageId: nullableUuid,
    updatedAt: timestamp,
    version: count,
  },
  projects: {
    createdAt: timestamp,
    iconKey: { kind: 'text', max: 200, nonEmpty: true },
    lifecycleState: { kind: 'enum', values: ['active', 'archived'] },
    members: {
      kind: 'list',
      item: {
        kind: 'object',
        fields: { role: { kind: 'enum', values: ['editor', 'viewer'] }, userId: uuid },
      },
      max: MAX_LIST,
    },
    name,
    projectId: uuid,
    sortOrder: nonNegative,
    sourceKind: { kind: 'enum', values: ['none', 'repository'] },
    updatedAt: timestamp,
    visibility: { kind: 'enum', values: ['members', 'workspace'] },
  },
  tasks: {
    agentId: nullableUuid,
    channelId: nullableUuid,
    createdAt: timestamp,
    creatorUserId: uuid,
    kind: { kind: 'enum', values: ['bug', 'chore', 'feature'] },
    lifecycleState: {
      kind: 'enum',
      values: [
        'archived',
        'cancelled',
        'completed',
        'created',
        'in_progress',
        'in_review',
        'queued',
      ],
    },
    messageId: nullableUuid,
    objective: {
      kind: 'text',
      max: PORTABLE_WORKSPACE_EXPORT_MAX_MESSAGE_TEXT_LENGTH,
      nullable: true,
      sealed: 'task-objective',
    },
    objectiveContentRefId: nullableUuid,
    priority: { kind: 'enum', values: ['high', 'low', 'normal', 'urgent'] },
    projectId: nullableUuid,
    taskId: uuid,
    threadRootMessageId: nullableUuid,
    title: { ...name, sealed: 'task-title' },
    updatedAt: timestamp,
    version: count,
  },
  taskDependencies: { dependsOnTaskId: uuid, taskId: uuid },
  users: { displayName: nullableText, userId: uuid },
} as const satisfies Readonly<Record<string, RecordSpec>>

/** Version 2 adds message artifact links, body availability and the artifact family. */
const recordSpecsV2 = {
  ...recordSpecs,
  artifacts: {
    agentId: nullableUuid,
    artifactId: uuid,
    availabilityAtExport: { kind: 'enum', values: portableArtifactAvailabilities },
    checksumSha256: sha256,
    createdAt: timestamp,
    filename: { kind: 'text', max: 1024, nonEmpty: true, sealed: 'artifact-name' },
    locationKind: { kind: 'enum', values: portableArtifactLocationKinds },
    mediaType: { kind: 'text', max: 255, nonEmpty: true },
    retentionPolicy: { kind: 'enum', values: portableArtifactRetentionPolicies },
    sensitivity: { kind: 'enum', values: portableArtifactSensitivities },
    sizeBytes: nonNegative,
    taskId: nullableUuid,
    updatedAt: timestamp,
    version: count,
  },
  contentRefs: {
    ...recordSpecs.contentRefs,
    bodyAvailabilityAtExport: { kind: 'enum', values: portableBodyAvailabilities },
  },
  messages: {
    ...recordSpecs.messages,
    artifactIds: { kind: 'list', item: uuid, max: 1000 },
  },
  tasks: {
    ...recordSpecs.tasks,
    followUps: {
      kind: 'list',
      item: {
        kind: 'object',
        fields: {
          author: { kind: 'enum', values: ['agent', 'person'] },
          createdAt: timestamp,
          dueAt: timestamp,
          firedAt: { kind: 'timestamp', optional: true },
          id: uuid,
          scheduledByUserId: { kind: 'uuid', optional: true },
          state: { kind: 'enum', values: ['cancelled', 'fired', 'scheduled'] },
          title: {
            kind: 'text',
            max: TASK_FOLLOW_UP_TITLE_LIMIT,
            nonEmpty: true,
            sealed: 'task-follow-up',
          },
        },
      },
      max: TASK_FOLLOW_UP_LIMIT,
      optional: true,
    },
  },
} as const satisfies Readonly<Record<string, RecordSpec>>

const workspaceSpec = {
  accent: {
    kind: 'enum',
    nullable: true,
    values: ['amber', 'blue', 'cyan', 'green', 'pink', 'violet'],
  },
  createdAt: timestamp,
  logoKind: { kind: 'enum', values: ['box', 'emoji', 'home', 'icon', 'monogram'] },
  logoValue: { kind: 'text', max: 32, nullable: true },
  name,
  scene: { kind: 'enum', values: ['home', 'work'] },
  updatedAt: timestamp,
  version: count,
  workspaceId: uuid,
} as const satisfies RecordSpec

const familySpec = (item: RecordSpec) =>
  ({ kind: 'list', item: { kind: 'object', fields: item }, max: MAX_LIST }) as const

const contentSpecV1 = {
  agents: familySpec(recordSpecs.agents),
  channels: familySpec(recordSpecs.channels),
  contentRefs: familySpec(recordSpecs.contentRefs),
  executionAttempts: familySpec(recordSpecs.executionAttempts),
  messages: familySpec(recordSpecs.messages),
  projects: familySpec(recordSpecs.projects),
  taskDependencies: familySpec(recordSpecs.taskDependencies),
  tasks: familySpec(recordSpecs.tasks),
  users: familySpec(recordSpecs.users),
  workspace: { kind: 'object', fields: workspaceSpec },
} as const satisfies RecordSpec

const contentSpecV2 = {
  ...contentSpecV1,
  artifacts: familySpec(recordSpecsV2.artifacts),
  contentRefs: familySpec(recordSpecsV2.contentRefs),
  messages: familySpec(recordSpecsV2.messages),
  tasks: familySpec(recordSpecsV2.tasks),
} as const satisfies RecordSpec

const documentSpecV1 = {
  content: { kind: 'object', fields: contentSpecV1 },
  contentDigest: {
    kind: 'object',
    fields: { algorithm: { kind: 'literal', value: 'sha256' }, value: sha256 },
  },
  exclusions: {
    kind: 'list',
    item: {
      kind: 'object',
      fields: {
        authority: name,
        class: name,
        reason: { kind: 'text', max: 1000, nonEmpty: true },
        treatment: { kind: 'enum', values: portableExportTreatments },
      },
    },
    max: 100,
  },
  exportedAt: timestamp,
  exportedBy: {
    kind: 'object',
    fields: { role: { kind: 'enum', values: portableWorkspaceRoles }, userId: uuid },
  },
  format: { kind: 'literal', value: PORTABLE_WORKSPACE_EXPORT_FORMAT },
  formatVersion: { kind: 'literal', value: PORTABLE_WORKSPACE_EXPORT_V1_FORMAT_VERSION },
} as const satisfies RecordSpec

const documentSpecV2 = {
  ...documentSpecV1,
  content: { kind: 'object', fields: contentSpecV2 },
  formatVersion: { kind: 'literal', value: PORTABLE_WORKSPACE_EXPORT_FORMAT_VERSION },
} as const satisfies RecordSpec

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isIsoTimestamp = (value: string) =>
  !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value

/** Stops a check once the sink is full; never escapes `validatePortableWorkspaceExport`. */
const sinkFull = Symbol('portable export issue sink full')

class IssueSink {
  readonly issues: PortableWorkspaceExportIssue[] = []

  /**
   * Stops the check at `PORTABLE_WORKSPACE_EXPORT_MAX_ISSUES`, so a malformed bundle cannot turn
   * each of its bytes into a reported issue.
   */
  add(code: PortableWorkspaceExportIssueCode, path: string, message: string) {
    this.issues.push(Object.freeze({ code, message, path }))
    if (this.issues.length >= PORTABLE_WORKSPACE_EXPORT_MAX_ISSUES) throw sinkFull
  }
}

function checkField(spec: FieldSpec, value: unknown, path: string, sink: IssueSink): void {
  if (value === null) {
    if ('nullable' in spec && spec.nullable) return
    sink.add('shape', path, 'must not be null')
    return
  }
  switch (spec.kind) {
    case 'bool':
      if (typeof value !== 'boolean') sink.add('shape', path, 'must be a boolean')
      return
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value))
        sink.add('value', path, 'is not an allowed value')
      return
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < spec.min)
        sink.add('value', path, `must be an integer of at least ${spec.min}`)
      return
    case 'literal':
      if (value !== spec.value) sink.add('value', path, 'is not the required literal')
      return
    case 'sha256':
      if (typeof value !== 'string' || !SHA256_PATTERN.test(value))
        sink.add('value', path, 'must be a lowercase sha256 hex digest')
      return
    case 'text':
      if (typeof value !== 'string') {
        sink.add('shape', path, 'must be a string')
        return
      }
      if (spec.sealed && isSealedText(value)) {
        const seal = parseSealedText(value)
        const { sealed: field, max } = spec
        // Which record it is bound to is checked with the document's other references.
        if (!storableText(value, max, { field, recordId: seal?.recordId }))
          sink.add('value', path, 'must be a well-formed sealed text of this field')
        return
      }
      if (value.length > spec.max) sink.add('limit', path, `exceeds ${spec.max} characters`)
      if (spec.nonEmpty && value.trim().length === 0) sink.add('value', path, 'must not be blank')
      return
    case 'timestamp':
      if (typeof value !== 'string' || !isIsoTimestamp(value))
        sink.add('value', path, 'must be a canonical ISO-8601 timestamp')
      return
    case 'uuid':
      if (typeof value !== 'string' || !UUID_PATTERN.test(value))
        sink.add('value', path, 'must be a lowercase UUID')
      return
    case 'list': {
      if (!Array.isArray(value)) {
        sink.add('shape', path, 'must be an array')
        return
      }
      if (value.length > spec.max) sink.add('limit', path, `exceeds ${spec.max} records`)
      value.slice(0, spec.max).forEach((item, index) => {
        checkField(spec.item, item, `${path}[${index}]`, sink)
      })
      return
    }
    case 'object':
      checkRecord(spec.fields, value, path, sink)
      return
    case 'variant': {
      if (!isPlainObject(value)) {
        sink.add('shape', path, 'must be an object')
        return
      }
      const tag = value[spec.tag]
      const variant =
        typeof tag === 'string' && Object.hasOwn(spec.variants, tag)
          ? spec.variants[tag]
          : undefined
      if (!variant) {
        sink.add('value', `${path}.${spec.tag}`, 'is not an allowed variant')
        return
      }
      checkRecord(variant, value, path, sink)
      return
    }
  }
}

function checkRecord(spec: RecordSpec, value: unknown, path: string, sink: IssueSink): void {
  if (!isPlainObject(value)) {
    sink.add('shape', path, 'must be an object')
    return
  }
  for (const key of Object.keys(spec)) {
    const field = spec[key]!
    if (!Object.hasOwn(value, key)) {
      if ('optional' in field && field.optional) continue
      sink.add('missing_field', `${path}.${key}`, 'is required')
      continue
    }
    checkField(field, value[key], `${path}.${key}`, sink)
  }
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(spec, key))
      sink.add('unknown_field', `${path}.${key}`, 'is not part of this format version')
  }
}

type Records = readonly Record<string, unknown>[]

function recordsOf(value: unknown): Records {
  return Array.isArray(value) ? (value as Records) : []
}

function uniqueIds(
  records: Records,
  key: string,
  family: string,
  sink: IssueSink,
  compositeKey?: (record: Record<string, unknown>) => string
) {
  const seen = new Set<string>()
  records.forEach((record, index) => {
    const id = compositeKey ? compositeKey(record) : String(record[key])
    if (seen.has(id)) sink.add('duplicate', `content.${family}[${index}].${key}`, 'is repeated')
    seen.add(id)
  })
  return seen
}

/**
 * Referential closure and cross-field invariants the field descriptors cannot
 * express. A document that passes is restorable: every reference resolves
 * inside the document, so an import never has to guess or create a record.
 */
function checkContent(
  content: Record<string, unknown>,
  formatVersion: 1 | 2,
  sink: IssueSink
): void {
  const users = recordsOf(content.users)
  const agents = recordsOf(content.agents)
  const projects = recordsOf(content.projects)
  const channels = recordsOf(content.channels)
  const messages = recordsOf(content.messages)
  const tasks = recordsOf(content.tasks)
  const contentRefs = recordsOf(content.contentRefs)

  const userIds = uniqueIds(users, 'userId', 'users', sink)
  const agentIds = uniqueIds(agents, 'agentId', 'agents', sink)
  const projectIds = uniqueIds(projects, 'projectId', 'projects', sink)
  const channelIds = uniqueIds(channels, 'channelId', 'channels', sink)
  const messageIds = uniqueIds(messages, 'messageId', 'messages', sink)
  const taskIds = uniqueIds(tasks, 'taskId', 'tasks', sink)
  const contentRefIds = uniqueIds(contentRefs, 'contentRefId', 'contentRefs', sink)
  const artifacts = recordsOf(content.artifacts)
  const artifactIds = uniqueIds(artifacts, 'artifactId', 'artifacts', sink)
  const messageChannel = new Map<string, string>(
    messages.map((message) => [String(message.messageId), String(message.channelId)] as const)
  )

  const requireRef = (ids: Set<string>, id: unknown, path: string, label: string) => {
    if (typeof id === 'string' && !ids.has(id))
      sink.add('closure', path, `does not resolve to an exported ${label}`)
  }
  const requireParticipant = (participant: Record<string, unknown>, path: string) => {
    if (participant.kind === 'user')
      requireRef(userIds, participant.userId, `${path}.userId`, 'user')
    else requireRef(agentIds, participant.agentId, `${path}.agentId`, 'agent')
  }

  // A seal is bound to the record that holds it, as the message routes require on write, so a
  // restore cannot store ciphertext moved from another message or another workspace.
  let sealWorkspaceId: string | undefined
  const requireSealBinding = (
    sealed: SealedMessageBody,
    message: Record<string, unknown>,
    path: string
  ) => {
    sealWorkspaceId ??= sealed.workspaceId
    if (sealed.workspaceId !== sealWorkspaceId)
      sink.add('invariant', `${path}.workspaceId`, 'every seal names the same workspace')
    const sender = message.sender as Record<string, unknown>
    if (sealed.field === 'body' || sealed.field === 'prompt') {
      if (sealed.messageId !== message.messageId)
        sink.add('invariant', `${path}.messageId`, 'a body is sealed for its own message')
    } else if (sender.kind === 'user') {
      sink.add(
        'invariant',
        `${path}.field`,
        'only a runtime result carries an answer or conclusion'
      )
    }
  }

  // A sealed name is bound to its record too, so one moved between records is refused here.
  const requireSealedTextBinding = (value: unknown, recordId: unknown, path: string) => {
    if (isSealedText(value) && parseSealedText(value)?.recordId !== recordId)
      sink.add('invariant', path, 'a sealed text is sealed for its own record')
  }

  for (const [index, project] of projects.entries()) {
    const base = `content.projects[${index}]`
    uniqueIds(recordsOf(project.members), 'userId', `projects[${index}].members`, sink)
    for (const [memberIndex, member] of recordsOf(project.members).entries())
      requireRef(userIds, member.userId, `${base}.members[${memberIndex}].userId`, 'user')
  }

  for (const [index, agent] of agents.entries()) {
    const base = `content.agents[${index}]`
    requireRef(projectIds, agent.projectId, `${base}.projectId`, 'project')
    if (
      agent.isWorkspaceLead === true &&
      (agent.projectId !== null || agent.lifecycleState === 'archived')
    )
      sink.add('invariant', base, 'the workspace lead is standalone and never archived')
  }

  for (const [index, channel] of channels.entries()) {
    const base = `content.channels[${index}]`
    requireSealedTextBinding(channel.title, channel.channelId, `${base}.title`)
    requireRef(projectIds, channel.projectId, `${base}.projectId`, 'project')
    requireRef(agentIds, channel.agentId, `${base}.agentId`, 'agent')
    requireRef(taskIds, channel.taskId, `${base}.taskId`, 'task')
    const kindMatches =
      channel.kind === 'project'
        ? channel.projectId !== null && channel.agentId === null
        : channel.kind === 'direct_agent'
          ? channel.agentId !== null
          : // A group has no Agent binding; it may be filed in a project.
            channel.agentId === null
    if (!kindMatches) sink.add('invariant', base, 'channel kind does not match its links')
    if (channel.isPrimaryProjectChannel === true && channel.kind !== 'project')
      sink.add('invariant', base, 'only project channels are primary')
    const participants = recordsOf(channel.participants)
    // By identity, not by encoding: the same participant written with its keys in another order
    // is still the same participant.
    const keys = participants.map((participant) =>
      participant.kind === 'user'
        ? `user:${String(participant.userId)}`
        : `agent:${String(participant.agentId)}`
    )
    if (new Set(keys).size !== keys.length)
      sink.add('duplicate', `${base}.participants`, 'is repeated')
    for (const [pIndex, participant] of participants.entries())
      requireParticipant(participant, `${base}.participants[${pIndex}]`)
  }

  for (const [index, message] of messages.entries()) {
    const base = `content.messages[${index}]`
    requireRef(channelIds, message.channelId, `${base}.channelId`, 'channel')
    requireRef(taskIds, message.taskId, `${base}.taskId`, 'task')
    const sender = message.sender as Record<string, unknown>
    if (sender.kind === 'user') requireRef(userIds, sender.userId, `${base}.sender.userId`, 'user')
    if (sender.kind === 'agent')
      requireRef(agentIds, sender.agentId, `${base}.sender.agentId`, 'agent')
    for (const [mIndex, mention] of recordsOf(message.mentions).entries())
      requireParticipant(mention, `${base}.mentions[${mIndex}]`)
    const body = message.body as Record<string, unknown>
    if (body.kind === 'content_ref')
      requireRef(contentRefIds, body.contentRefId, `${base}.body.contentRefId`, 'content ref')
    if (body.kind === 'sealed') {
      if (!isSealedMessageBody(body.sealed))
        sink.add('invariant', `${base}.body.sealed`, 'must be a well-formed seal')
      else requireSealBinding(body.sealed, message, `${base}.body.sealed`)
    }
    if (body.kind === 'status' && !isMessageBodyStatus(body.status))
      sink.add('invariant', `${base}.body.status`, 'must be a well-formed status')
    if (formatVersion === 2) {
      const links = Array.isArray(message.artifactIds) ? (message.artifactIds as unknown[]) : []
      for (const [linkIndex, artifactId] of links.entries()) {
        requireRef(artifactIds, artifactId, `${base}.artifactIds[${linkIndex}]`, 'artifact')
        const previous = linkIndex > 0 ? links[linkIndex - 1] : undefined
        if (
          typeof previous === 'string' &&
          typeof artifactId === 'string' &&
          !(previous < artifactId)
        )
          sink.add('invariant', `${base}.artifactIds`, 'must ascend with no repeats')
      }
      if (body.kind === 'deleted' && links.length > 0)
        sink.add('invariant', `${base}.artifactIds`, 'a deleted message links no artifact')
    }
    const deleted = body.kind === 'deleted'
    if (deleted !== (message.deletedAt !== null))
      sink.add(
        'invariant',
        base,
        'a deleted message carries no body and a body carries no deletion'
      )
    for (const link of ['threadRootMessageId', 'replyToMessageId'] as const) {
      const target = message[link]
      if (target === null || target === undefined) continue
      requireRef(messageIds, target, `${base}.${link}`, 'message')
      if (typeof target === 'string' && messageChannel.get(target) !== message.channelId)
        sink.add('invariant', `${base}.${link}`, 'must reference a message in the same channel')
    }
  }

  // Conversation order is part of the document. Channels ascend, and each channel's messages are
  // contiguous and number 1, 2, 3... in the order they are listed.
  type Ordered = Readonly<{ channelId: string; channelOrder: number }>
  const ordered = messages as readonly Ordered[]
  for (const [index, message] of ordered.entries()) {
    const previous = index > 0 ? ordered[index - 1] : undefined
    const base = `content.messages[${index}]`
    if (
      previous &&
      previous.channelId !== message.channelId &&
      message.channelId <= previous.channelId
    )
      sink.add(
        'invariant',
        `${base}.channelId`,
        'channels must ascend, and each channel must be listed as one contiguous run'
      )
    const expected =
      previous && previous.channelId === message.channelId ? previous.channelOrder + 1 : 1
    if (message.channelOrder !== expected)
      sink.add(
        'invariant',
        `${base}.channelOrder`,
        'must be the next position in its channel, from 1'
      )
  }

  for (const [index, ref] of contentRefs.entries()) {
    const base = `content.contentRefs[${index}]`
    requireRef(taskIds, ref.taskId, `${base}.taskId`, 'task')
    requireRef(messageIds, ref.messageId, `${base}.messageId`, 'message')
    if (ref.contentType === 'message_body' && ref.taskId !== null)
      sink.add('invariant', base, 'a message body is attached to a message, not a task')
    if (
      (ref.contentType === 'task_objective' || ref.contentType === 'task_input') &&
      ref.messageId !== null
    )
      sink.add('invariant', base, 'a task objective or input is attached to a task, not a message')
    if (
      formatVersion === 2 &&
      (ref.bodyAvailabilityAtExport === 'deleted') !== (ref.bodyState === 'deleted')
    )
      sink.add(
        'invariant',
        `${base}.bodyAvailabilityAtExport`,
        'a body is deleted in its availability exactly when its state is deleted'
      )
  }

  for (const [index, artifact] of artifacts.entries()) {
    const base = `content.artifacts[${index}]`
    requireRef(taskIds, artifact.taskId, `${base}.taskId`, 'task')
    requireRef(agentIds, artifact.agentId, `${base}.agentId`, 'agent')
    const previous = index > 0 ? artifacts[index - 1] : undefined
    if (
      previous &&
      typeof previous.artifactId === 'string' &&
      typeof artifact.artifactId === 'string' &&
      !(previous.artifactId < artifact.artifactId)
    )
      sink.add('invariant', `${base}.artifactId`, 'artifacts must ascend by id')
  }

  for (const [index, task] of tasks.entries()) {
    const base = `content.tasks[${index}]`
    requireSealedTextBinding(task.title, task.taskId, `${base}.title`)
    requireSealedTextBinding(task.objective, task.taskId, `${base}.objective`)
    requireRef(userIds, task.creatorUserId, `${base}.creatorUserId`, 'user')
    requireRef(agentIds, task.agentId, `${base}.agentId`, 'agent')
    for (const [at, followUp] of recordsOf(task.followUps).entries()) {
      requireSealedTextBinding(followUp.title, task.taskId, `${base}.followUps[${at}].title`)
      requireRef(
        userIds,
        followUp.scheduledByUserId,
        `${base}.followUps[${at}].scheduledByUserId`,
        'user'
      )
    }
    requireRef(projectIds, task.projectId, `${base}.projectId`, 'project')
    requireRef(channelIds, task.channelId, `${base}.channelId`, 'channel')
    requireRef(messageIds, task.messageId, `${base}.messageId`, 'message')
    requireRef(messageIds, task.threadRootMessageId, `${base}.threadRootMessageId`, 'message')
    requireRef(
      contentRefIds,
      task.objectiveContentRefId,
      `${base}.objectiveContentRefId`,
      'content ref'
    )
    if ((task.objective === null) === (task.objectiveContentRefId === null))
      sink.add('invariant', base, 'exactly one of objective or objectiveContentRefId is present')
  }

  const dependencyKeys = new Set<string>()
  for (const [index, dependency] of recordsOf(content.taskDependencies).entries()) {
    const base = `content.taskDependencies[${index}]`
    requireRef(taskIds, dependency.taskId, `${base}.taskId`, 'task')
    requireRef(taskIds, dependency.dependsOnTaskId, `${base}.dependsOnTaskId`, 'task')
    if (dependency.taskId === dependency.dependsOnTaskId)
      sink.add('invariant', base, 'a task cannot depend on itself')
    const key = `${String(dependency.taskId)}>${String(dependency.dependsOnTaskId)}`
    if (dependencyKeys.has(key)) sink.add('duplicate', base, 'is repeated')
    dependencyKeys.add(key)
  }

  uniqueIds(
    recordsOf(content.executionAttempts),
    'attempt',
    'executionAttempts',
    sink,
    (record) => `${String(record.taskId)}#${String(record.attempt)}`
  )
  for (const [index, attempt] of recordsOf(content.executionAttempts).entries())
    requireRef(taskIds, attempt.taskId, `content.executionAttempts[${index}].taskId`, 'task')
}

/**
 * Validate an untrusted value as a version-2 or version-1 portable export. Pure and
 * total: it never throws, and every problem is reported as an issue with a path. The
 * document's `formatVersion` picks the contract; any other version is refused. Validation
 * proves structure, closure and invariants. It does not check the content digest (the
 * database layer does) and it does not check audience.
 */
export function validatePortableWorkspaceExport(value: unknown): PortableWorkspaceExportValidation {
  const sink = new IssueSink()
  try {
    checkDocument(value, sink)
  } catch (error) {
    if (error !== sinkFull) throw error
  }
  if (sink.issues.length > 0) return { issues: Object.freeze(sink.issues), ok: false }
  return { document: value as AnyPortableWorkspaceExport, ok: true }
}

function checkDocument(value: unknown, sink: IssueSink): void {
  const formatVersion =
    isPlainObject(value) && value.formatVersion === PORTABLE_WORKSPACE_EXPORT_V1_FORMAT_VERSION
      ? PORTABLE_WORKSPACE_EXPORT_V1_FORMAT_VERSION
      : PORTABLE_WORKSPACE_EXPORT_FORMAT_VERSION
  checkRecord(formatVersion === 1 ? documentSpecV1 : documentSpecV2, value, 'document', sink)
  if (sink.issues.length === 0 && isPlainObject(value)) {
    const ledger =
      formatVersion === 1
        ? PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS
        : PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS
    if (canonicalPortableJson(value.exclusions) !== canonicalPortableJson(ledger))
      sink.add(
        'exclusions',
        'document.exclusions',
        `must carry the version-${formatVersion} exclusion ledger verbatim`
      )
    checkContent(value.content as Record<string, unknown>, formatVersion, sink)
  }
}

/**
 * A validated document's content in the version-2 shape. Version-2 content is returned as is.
 * Version-1 content gains what version 1 never recorded, stated as unknown rather than
 * invented: no artifacts, no artifact links, and every undeleted body `missing`, which is
 * what any destination holds for it.
 */
export function upgradePortableWorkspaceContent(
  document: AnyPortableWorkspaceExport
): PortableWorkspaceExportContent {
  if (document.formatVersion === PORTABLE_WORKSPACE_EXPORT_FORMAT_VERSION) return document.content
  return withoutLocalState(document.content)
}

/**
 * The part of a version-2 content that a restore writes and reads back. A restore holds no
 * artifact and no body, so artifacts and artifact links are dropped and every undeleted body
 * reads `missing`. An import verifies its readback against this projection of the bundle.
 */
export function portableRestorableContent(
  content: PortableWorkspaceExportContent
): PortableWorkspaceExportContent {
  return withoutLocalState(content)
}

/** The content with no artifact and no body held: what a v1 document carries, and what a restore writes. */
function withoutLocalState(
  content: PortableWorkspaceExportContent | PortableWorkspaceExportContentV1
): PortableWorkspaceExportContent {
  return {
    ...content,
    artifacts: [],
    contentRefs: content.contentRefs.map((ref) => ({
      ...ref,
      bodyAvailabilityAtExport: ref.bodyState === 'deleted' ? 'deleted' : 'missing',
    })),
    messages: content.messages.map((message) => ({ ...message, artifactIds: [] })),
  }
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys)
  if (!isPlainObject(value)) return value
  const sorted: Record<string, unknown> = Object.create(null)
  for (const key of Object.keys(value).toSorted()) sorted[key] = sortedKeys(value[key])
  return sorted
}

/**
 * The canonical JSON of a value: object keys sorted by code unit, no
 * insignificant whitespace, array order preserved. The content digest is the
 * SHA-256 of this string for `PortableWorkspaceExportContent`.
 */
export function canonicalPortableJson(value: unknown): string {
  return JSON.stringify(sortedKeys(value))
}
