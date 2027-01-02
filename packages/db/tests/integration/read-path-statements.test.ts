// Statement counts of the navigation read paths: the channel list, a message page and a search
// cost a fixed number of statements however many channels the workspace holds, and reads that
// share one snapshot resolve the caller's project scope and the snapshot's isolation once.
//
// Lane: bun --conditions=react-server test (DATABASE_URL). Skipped without a database.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'

import { accountConversationInbox } from '../../src/account-inbox'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentTopic,
  createMessage,
  createProjectChannel,
  listChannelsForUser,
  listMessagesForUser,
} from '../../src/conversations'
import { createAgent } from '../../src/agents'
import { createTemporaryUserSession } from '../../src/identity'
import { resolveProjectAccessScope } from '../../src/project-access'
import { createProject } from '../../src/projects'
import { markChannelReadState } from '../../src/read-state'
import * as schema from '../../src/schema'
import { searchWorkspaceForUser } from '../../src/search'
import { inReadSnapshot } from '../../src/transactions'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL
const messagesPerFixtureChannel = 3
const populatedFixtureChannels = 2

describe.skipIf(!connectionUrl)('read path statement counts', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 600_000),
      })
    ).principal
  }

  /** Runs `read` on a fresh single-connection client and counts the statements it sends. */
  async function counted<T>(read: (database: typeof connection.db) => Promise<T>) {
    const statements: string[] = []
    const parameters: unknown[][] = []
    const client = postgres(connectionUrl!, {
      debug: (_connection, query, values) => {
        // postgres.js may lazily discover custom array/domain types after the first parameterized
        // query; this connection setup is independent of the product read being counted.
        if (query.includes('from pg_catalog.pg_type')) return
        statements.push(query)
        parameters.push(values)
      },
      max: 1,
      prepare: false,
    })
    try {
      // Connection setup (type discovery) is not part of the read's cost.
      await client`select 1`
      statements.length = 0
      parameters.length = 0
      const result = await read(drizzle(client, { schema }) as unknown as typeof connection.db)
      return { parameters: [...parameters], result, statements: [...statements] }
    } finally {
      await client.end({ timeout: 5 })
    }
  }

  async function workspaceWith(channelCount: number) {
    const owner = await user('statements-owner')
    const member = await user('statements-member')
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `statements-${crypto.randomUUID()}`,
      name: 'Statements',
      owner,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member, 'member')
    const project = await createProject(connection.db, workspace.id, owner, {
      iconKey: 'box',
      name: 'Statements project',
    })
    const agent = await createAgent(connection.db, workspace.id, owner, {
      name: 'Statements agent',
      profileId: 'statements-profile',
      profileVersion: '1',
    })
    const channelIds: string[] = []
    for (let index = 0; index < channelCount; index += 1) {
      const channel = await createProjectChannel(connection.db, workspace.id, project.id, owner, {
        idempotencyKey: `statements-${index}`,
        title: `Statements ${index}`,
      })
      channelIds.push(channel.id)
    }
    // Participant-only topics: one the member is on, one they are not.
    const memberTopic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      agent.id,
      member,
      {
        idempotencyKey: 'member-topic',
        title: 'Member topic',
      }
    )
    const ownerTopic = await createDirectAgentTopic(connection.db, workspace.id, agent.id, owner, {
      idempotencyKey: 'owner-topic',
      title: 'Owner topic',
    })
    for (const channelId of channelIds.slice(0, populatedFixtureChannels)) {
      for (let index = 0; index < messagesPerFixtureChannel; index += 1) {
        const body = sealedBody(`message ${index}`)
        await createMessage(connection.db, workspace.id, channelId, owner, {
          ...body,
          idempotencyKey: crypto.randomUUID(),
          sender: owner,
        } as never)
      }
    }
    return { channelIds, member, memberTopic, owner, ownerTopic, workspaceId: workspace.id }
  }

  test('the channel list costs the same statements for 2 channels as for 12', async () => {
    const small = await workspaceWith(2)
    const large = await workspaceWith(12)
    const listSmall = await counted((database) =>
      listChannelsForUser(database, small.workspaceId, small.member)
    )
    const listLarge = await counted((database) =>
      listChannelsForUser(database, large.workspaceId, large.member)
    )
    // Begin, isolation, the project scope, the channel rows, every listed channel's participants
    // at once, commit. JIT is off on the runtime role, not per read.
    expect(listSmall.statements).toHaveLength(6)
    expect(listLarge.statements).toHaveLength(6)
    expect(listLarge.statements).not.toContain('set local jit = off')
    // The answer is what the per-channel reader returned: the member's own topic is listed
    // with its roster, the owner's private topic is not, and every workspace channel is.
    const ids = listLarge.result.map((channel) => channel.id)
    expect(ids).toContain(large.memberTopic.id)
    expect(ids).not.toContain(large.ownerTopic.id)
    for (const channelId of large.channelIds) expect(ids).toContain(channelId)
    expect(listLarge.result).toEqual(
      await listChannelsForUser(connection.db, large.workspaceId, large.member)
    )
    expect(listLarge.result.find((channel) => channel.id === large.memberTopic.id)).toMatchObject(
      large.memberTopic
    )
  })

  test('a message page reads the channel once and the scope once', async () => {
    const { channelIds, owner, workspaceId } = await workspaceWith(2)
    const page = await counted((database) =>
      listMessagesForUser(database, workspaceId, channelIds[0]!, owner, { limit: 50, tail: true })
    )
    expect(page.result.messages).toHaveLength(3)
    // Begin, isolation, the project scope, the channel, the page, its mentions and artifact
    // references in one union, commit.
    expect(page.statements).toHaveLength(7)
  })

  test('a search applies channel access inside its own statement', async () => {
    const small = await workspaceWith(2)
    const large = await workspaceWith(12)
    const searchSmall = await counted((database) =>
      searchWorkspaceForUser(database, small.workspaceId, small.member, 'Statements')
    )
    const searchLarge = await counted((database) =>
      searchWorkspaceForUser(database, large.workspaceId, large.member, 'Statements')
    )
    // Begin, isolation, the project scope, the group admissions, five searches, commit.
    expect(searchSmall.statements).toHaveLength(10)
    expect(searchLarge.statements).toHaveLength(10)
    // The twelve channels and the project's primary channel, which shares its name.
    const channelHits = searchLarge.result.results.filter((hit) => hit.kind === 'channel')
    expect(channelHits).toHaveLength(13)
    const topics = await counted((database) =>
      searchWorkspaceForUser(database, large.workspaceId, large.member, 'topic')
    )
    expect(topics.result.results.map((hit) => hit.id)).toEqual([large.memberTopic.id])
  })

  test('one snapshot resolves its isolation and the project scope once', async () => {
    const { owner, workspaceId } = await workspaceWith(1)
    const nested = await counted((database) =>
      inReadSnapshot(database, async (snapshot) => {
        const first = await resolveProjectAccessScope(snapshot, workspaceId, owner.userId)
        const again = await inReadSnapshot(snapshot, (inner) =>
          resolveProjectAccessScope(inner, workspaceId, owner.userId)
        )
        return { again, first }
      })
    )
    expect(nested.result.again).toBe(nested.result.first)
    expect(nested.result.first).toMatchObject({ privileged: true, role: 'owner' })
    // Begin, isolation, one scope read, commit: no isolation probe for the nested use and no
    // second scope read.
    expect(nested.statements).toHaveLength(4)
    // Outside a snapshot every call reads afresh.
    const loose = await counted(async (database) => {
      await resolveProjectAccessScope(database, workspaceId, owner.userId)
      await resolveProjectAccessScope(database, workspaceId, owner.userId)
    })
    expect(loose.statements).toHaveLength(2)
  })

  test('marking a channel read checks access to that channel alone', async () => {
    const { channelIds, member, ownerTopic, workspaceId } = await workspaceWith(12)
    const target = channelIds[0]!
    const marked = await counted((database) =>
      markChannelReadState(database, workspaceId, target, member, 'read')
    )
    // The access gate is the accessible-channel rule asked about the target only, so its statement
    // carries the channel id rather than returning all thirteen channels.
    const gate = marked.statements.findIndex((statement) =>
      statement.startsWith('select "kind" from "app"."channels"')
    )
    expect(gate).toBeGreaterThanOrEqual(0)
    expect(marked.parameters[gate]).toContain(target)
    // Begin, the project scope, the gate, the newest message, the stored mark, commit; a channel
    // that is not a group reads no admission and takes no group lock. Then the read state's own
    // snapshot: begin, scope, admissions, channels, threads, commit. The first mark also writes
    // the watermark and its event.
    const firstRead = marked.statements.findIndex((statement) => /read only/.test(statement))
    expect(firstRead).toBeGreaterThan(gate)
    expect(marked.statements.slice(0, firstRead).join('\n')).not.toContain('group_admissions')
    // The narrowed gate still refuses a channel the member cannot see.
    await expect(
      markChannelReadState(connection.db, workspaceId, ownerTopic.id, member, 'read')
    ).rejects.toThrow('Read state unavailable')
  })

  test('the account inbox keeps unread message scans indexed and bounded', async () => {
    const { owner, workspaceId } = await workspaceWith(3)
    const inbox = await counted((database) => accountConversationInbox(database, owner))
    expect(inbox.result.conversations.length).toBeGreaterThan(0)
    const index = inbox.statements.findIndex((statement) =>
      statement.includes('as "topLevelUnreadCount"')
    )
    expect(index).toBeGreaterThanOrEqual(0)
    // The per-channel unread counts read `messages` once per listed channel. Bound to the
    // channel's workspace they can use the live-message index (workspace, channel, thread
    // root, sequence) without touching the table; bound to the channel alone they can only
    // walk every message of the channel through the channel index and read each row. With
    // scans that ignore indexes disabled, check the chosen index conditions and actual work.
    const explainer = postgres(connectionUrl!, { max: 1 })
    const plan = await explainer
      .begin(async (transaction) => {
        await transaction`set local enable_seqscan = off`
        await transaction`set local enable_bitmapscan = off`
        // Other tests can leave one message per workspace, making messages_task_idx look
        // like a one-row lookup. Isolate statistics while keeping the migrated indexes
        // and many unrelated channels that no scan of the owner's channels should visit.
        await transaction`create temp table messages (like app.messages including defaults) on commit drop`
        const indexes = await transaction`
          select indexdef from pg_indexes where schemaname = 'app' and tablename = 'messages'
        `
        for (const { indexdef } of indexes) {
          expect(indexdef).toContain(' ON app.messages ')
          await transaction.unsafe(indexdef.replace(' ON app.messages ', ' ON pg_temp.messages '))
        }
        await transaction`
          insert into pg_temp.messages select * from app.messages where workspace_id = ${workspaceId}
        `
        await transaction`
          insert into pg_temp.messages (
            workspace_id, channel_id, sequence, sender_kind, sender_system_id, idempotency_key,
            create_payload_hash, body_status
          )
          select ${workspaceId}, gen_random_uuid(), (select max(sequence) from pg_temp.messages) + n, 'system', 'fixture', n::text,
            repeat('a', 64), '{}'::jsonb
          from generate_series(1, 512) as n
        `
        await transaction`analyze pg_temp.messages`
        const statement = inbox.statements[index]!.replaceAll(
          '"app"."messages"',
          'pg_temp.messages'
        )
        expect(statement).not.toBe(inbox.statements[index])
        const [row] = await transaction.unsafe(
          `explain (analyze, buffers, format json) ${statement}`,
          inbox.parameters[index] as never[]
        )
        return (row as Record<string, unknown>)['QUERY PLAN'] as [{ Plan: PlanNode }]
      })
      .finally(() => explainer.end({ timeout: 5 }))
    const subplanScans = collectSubplanMessageScans(plan[0].Plan)
    expect(subplanScans.length).toBeGreaterThan(0)
    expect(subplanScans.some((scan) => scan['Index Name'] === 'messages_live_thread_idx')).toBe(
      true
    )
    for (const scan of subplanScans) {
      const indexName = scan['Index Name']
      const condition = scan['Index Cond']
      expect(condition).toContain('channel_id = channel.id')
      if (indexName === 'messages_channel_order_idx') {
        expect(scan.Filter).toContain('workspace_id = channel.workspace_id')
        expect(scan.Filter).toContain('thread_root_message_id IS NULL')
        expect(condition).toContain('sequence > COALESCE(read_state.last_read_sequence')
      } else {
        expect(['messages_live_thread_idx', 'messages_workspace_thread_idx']).toContain(indexName)
        expect(condition).toContain('workspace_id = channel.workspace_id')
        expect(condition).toMatch(/thread_root_message_id IS (NOT )?NULL/)
        if (condition?.includes('thread_root_message_id IS NULL')) {
          expect(condition).toContain('sequence > COALESCE(read_state.last_read_sequence')
        }
      }
      if (indexName === 'messages_live_thread_idx') continue
      // Small estimates can favor a narrower, non-covering index. An estimate alone does
      // not bound the work: reject a fallback that actually scans beyond this fixture's
      // per-channel budget, including rows fetched only to be discarded by the live filter.
      expect(scan.Filter).toContain('deleted_at IS NULL')
      expect(scan['Plan Rows']).toBe(1)
      expect(legacyUnreadWorkIsBounded(scan, inbox.result.conversations.length)).toBe(true)
    }
  })
})

type PlanNode = {
  'Index Name'?: string
  'Index Cond'?: string
  'Plan Rows'?: number
  'Actual Loops'?: number
  'Actual Rows'?: number
  'Rows Removed by Filter'?: number
  Filter?: string
  'Node Type': string
  'Parent Relationship'?: string
  Plans?: PlanNode[]
  'Relation Name'?: string
}

/**
 * PG18 reports per-loop averages, not the worst invocation. Convert both counters
 * to conservative upper bounds for total physical rows, allowing for two-decimal
 * Actual Rows and integer Rows Removed by Filter rounding in EXPLAIN JSON.
 */
function legacyUnreadWorkIsBounded(scan: PlanNode, conversations: number): boolean {
  const loops = scan['Actual Loops'] ?? 0
  const rows = scan['Actual Rows'] ?? -1
  const removed = scan['Rows Removed by Filter'] ?? -1
  if (
    !Number.isSafeInteger(loops) ||
    loops < 1 ||
    loops > conversations ||
    !Number.isFinite(rows) ||
    rows < 0 ||
    !Number.isFinite(removed) ||
    removed < 0
  )
    return false
  const removalRounding = Math.floor(loops / 2)
  // Without display rounding, the fixture has only two channels with three rows
  // apiece. The only extra headroom covers an ambiguous half-row per invocation.
  const possibleExamined = Math.floor((rows + 0.005) * loops) + Math.floor((removed + 0.5) * loops)
  return possibleExamined <= populatedFixtureChannels * messagesPerFixtureChannel + removalRounding
}

/**
 * Scans of `messages` inside the plan's correlated subqueries (the per-channel counts). The
 * unread-mention count is left out: it is also a select-list subquery, but it reaches messages
 * from the reader's mention rows, not by walking the channel's live messages.
 */
function collectSubplanMessageScans(root: PlanNode): PlanNode[] {
  const scans: PlanNode[] = []
  const reads = (node: PlanNode, relation: string): boolean =>
    node['Relation Name'] === relation || (node.Plans ?? []).some((child) => reads(child, relation))
  const walk = (node: PlanNode, inSubplan: boolean) => {
    const subplan = node['Parent Relationship'] === 'SubPlan'
    if (subplan && reads(node, 'message_mentions')) return
    const below = inSubplan || subplan
    if (below && node['Relation Name'] === 'messages' && node['Index Name'] !== 'messages_pkey')
      scans.push(node)
    for (const child of node.Plans ?? []) walk(child, below)
  }
  walk(root, false)
  return scans
}
