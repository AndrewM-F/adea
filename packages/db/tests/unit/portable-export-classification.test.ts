import { describe, expect, test } from 'bun:test'
import { getTableName, is } from 'drizzle-orm'
import { PgTable } from 'drizzle-orm/pg-core'

import { PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS } from '@adea-ai/types/portable-export'

import * as schema from '../../src/schema'

// Every table in the app schema is either carried by the portable export
// (`portable`, with the family or column group it feeds) or named in the
// exclusion ledger with its class. A new table therefore fails this test until
// someone decides how it travels, so nothing reaches an export by default.
const portable: Readonly<Record<string, string>> = {
  agents: 'agents',
  channel_participants: 'channels.participants',
  channels: 'channels',
  content_refs: 'contentRefs',
  message_mentions: 'messages.mentions',
  messages: 'messages',
  project_members: 'projects.members',
  projects: 'projects',
  task_dependencies: 'taskDependencies',
  tasks: 'tasks',
  users: 'users',
  workspaces: 'workspace',
}

const excluded: Readonly<Record<string, string>> = {
  addressed_agent_turns: 'runtime_execution_state',
  // What an Agent remembers about one person is theirs alone, sealed; never part of a workspace copy.
  agent_memory: 'derived_and_personal_state',
  // Model choices name a machine's own connections, which do not move with an exported workspace.
  agent_model_profiles: 'derived_and_personal_state',
  artifact_reference_grants: 'artifact_bytes_and_locations',
  artifacts: 'artifact_bytes_and_locations',
  auth_identities: 'credentials',
  authorization_audit_records: 'derived_and_personal_state',
  channel_read_states: 'derived_and_personal_state',
  // Guest links are capabilities (a token digest and a browser binding) over a sealed snapshot the
  // relay cannot read, and guest suggestions are sealed envelopes waiting for the owner (#409).
  conversation_guest_feedback: 'runtime_execution_state',
  // The guest link audit trail is this installation's record of who shared what (#409 F5).
  conversation_guest_share_events: 'derived_and_personal_state',
  conversation_guest_shares: 'credentials',
  desktop_authorization_codes: 'credentials',
  desktop_sessions: 'credentials',
  event_inbox: 'derived_and_personal_state',
  // External agent links are per-person relay state, not workspace content: the link's token
  // digest is a credential, and its deliveries and sealed replies are transient envelopes that
  // live only until the person's device takes them (#387).
  // A binding is the link owner's authority to post as one workspace agent; an import into another
  // installation has no link to bind to.
  external_agent_bindings: 'authority_grants',
  external_agent_connections: 'credentials',
  external_agent_deliveries: 'runtime_execution_state',
  external_agent_replies: 'runtime_execution_state',
  // Copies of attached files, kept about 15 minutes so a linked agent can download them.
  external_agent_shared_files: 'artifact_bytes_and_locations',
  external_agent_oauth_clients: 'credentials',
  external_agent_oauth_grants: 'credentials',
  external_agent_subscriptions: 'credentials',
  // Sender-bound admission outcomes reference nonportable runtime turns and
  // grants. Restoring them could imply authority that was not restored.
  group_address_requests: 'runtime_execution_state',
  group_admissions: 'authority_grants',
  group_audience_grants: 'authority_grants',
  group_enlistment_grants: 'authority_grants',
  group_sharing_grants: 'authority_grants',
  // Quarantine rows are internal admission-denial and migration-provenance
  // evidence. Exporting them would disclose which legacy audiences failed
  // qualification, so they stay under the existing authority exclusion.
  legacy_audience_quarantine: 'authority_grants',
  // The child publication receipt is retained runtime execution and publication
  // evidence: it records what a terminal child published, together with the
  // canonical message it committed. A portable export carries neither, so the
  // table stays excluded rather than travelling as payload.
  lead_child_publications: 'runtime_execution_state',
  // Refusals bind a machine, dispatch, preparation and signed runtime evidence.
  lead_publication_refusals: 'runtime_execution_state',
  lead_turn_intents: 'runtime_execution_state',
  lead_turn_runtime: 'runtime_execution_state',
  management_authority_consumptions: 'job_effect_approval_evidence',
  message_artifact_references: 'artifact_bytes_and_locations',
  // Where one person's own phones and browsers are reached, and what they were told: neither is
  // workspace content, and an address works only for the installation it was registered with.
  push_devices: 'credentials',
  push_notices: 'derived_and_personal_state',
  retention_cleanup_receipts: 'job_effect_approval_evidence',
  retention_deletion_authorizations: 'job_effect_approval_evidence',
  retention_deletion_dispatches: 'job_effect_approval_evidence',
  retention_holds: 'job_effect_approval_evidence',
  runtime_node_challenges: 'credentials',
  runtime_node_keys: 'credentials',
  runtime_nodes: 'runtime_execution_state',
  // Operator denials for the hosted Sim service: authority state for this installation only.
  sim_allowlist_revocations: 'authority_grants',
  sim_launch_codes: 'credentials',
  sim_sessions: 'credentials',
  // The allowlist is an operator-managed entitlement grant for the hosted Sim service, not workspace
  // content; it must not travel with an export or reach another installation.
  sim_workspace_allowlist: 'authority_grants',
  task_execution_attempts: 'runtime_execution_state',
  task_mutations: 'derived_and_personal_state',
  temporary_user_sessions: 'credentials',
  thread_read_states: 'derived_and_personal_state',
  // A person's own photo and name belong to their account, not to any workspace they are in.
  user_profiles: 'derived_and_personal_state',
  workspace_deletions: 'soft_deleted_records',
  workspace_event_dispatches: 'derived_and_personal_state',
  workspace_event_sequences: 'derived_and_personal_state',
  workspace_events: 'derived_and_personal_state',
  // Whether guest links are allowed is a sharing policy over links that never travel (#409 F5).
  workspace_guest_share_policies: 'authority_grants',
  workspace_invitations: 'credentials',
  workspace_memberships: 'authority_grants',
}

describe('portable export coverage of the app schema', () => {
  const tableNames = Object.values(schema)
    .filter((value): value is PgTable => is(value, PgTable))
    .map((table) => getTableName(table))
    .toSorted()

  test('classifies every app table exactly once', () => {
    for (const name of tableNames) {
      const classes = [name in portable, name in excluded].filter(Boolean).length
      expect({ name, classes }).toEqual({ name, classes: 1 })
    }
  })

  test('names no stale table in either classification', () => {
    const known = new Set(tableNames)
    for (const name of [...Object.keys(portable), ...Object.keys(excluded)])
      expect(known.has(name)).toBe(true)
  })

  test('uses only classes the version-1 ledger declares', () => {
    const declared = new Set(PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS.map((entry) => entry.class))
    for (const className of Object.values(excluded)) expect(declared.has(className)).toBe(true)
  })

  test('withholds durable management effect claims with other effect evidence', () => {
    expect(excluded.management_authority_consumptions).toBe('job_effect_approval_evidence')
  })

  test('does not carry sender-bound group recovery requests into a portable restore', () => {
    expect(excluded.group_address_requests).toBe('runtime_execution_state')
    expect('group_address_requests' in portable).toBe(false)
    expect(tableNames).toContain('group_address_requests')
  })

  test('keeps the child publication receipt out of the portable payload', () => {
    // The receipt is retained runtime execution state, not a portable family: it
    // names the terminal child attempts and the message a child publication
    // committed, and a portable export must carry neither.
    expect(excluded.lead_child_publications).toBe('runtime_execution_state')
    expect('lead_child_publications' in portable).toBe(false)
    // The classification is only meaningful while the table exists.
    const known = new Set(
      Object.values(schema)
        .filter((value): value is PgTable => is(value, PgTable))
        .map((table) => getTableName(table))
    )
    expect(known.has('lead_child_publications')).toBe(true)
  })

  test('keeps machine-bound publication refusals out of the portable payload', () => {
    expect(excluded.lead_publication_refusals).toBe('runtime_execution_state')
    expect('lead_publication_refusals' in portable).toBe(false)
    expect(tableNames).toContain('lead_publication_refusals')
  })
})
