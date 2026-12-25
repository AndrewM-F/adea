import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq } from 'drizzle-orm'

import { createAgent, ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentChannel,
  createDirectAgentTopic,
  createMessage,
  getChannelForUser,
  listChannelsForUserPage,
} from '../../src/conversations'
import {
  listGroupChannelMessagesForUser,
  loadGroupRoster,
  postGroupChannelMessage,
} from '../../src/group-channels'
import { convertDirectConversationToGroup } from '../../src/group-grant-issuer'
import { createTemporaryUserSession } from '../../src/identity'
import { createLeadTurn, withAuthorizedLeadTurn } from '../../src/lead-turns'
import { setProjectMember, setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import * as schema from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, sealedPrompt, textOf } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('a direct conversation becomes a group in place', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `direct-to-group-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal
  }

  async function fixture() {
    const owner = await user('owner')
    const member = await user('member')
    const admin = await user('admin')
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Conversion workspace',
      owner,
    })
    await addWorkspaceMembership(connection.db, workspace.id, member, 'member')
    await addWorkspaceMembership(connection.db, workspace.id, admin, 'admin')
    const lead = await createAgent(connection.db, workspace.id, owner, {
      name: 'Octy',
      profileId: 'lead',
      profileVersion: '1',
    })
    const helper = await createAgent(connection.db, workspace.id, owner, {
      name: 'Helper',
      profileId: 'lead',
      profileVersion: '1',
    })
    const topic = await createDirectAgentTopic(connection.db, workspace.id, lead.id, owner, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Launch plan',
    })
    return { admin, helper, lead, member, owner, topic, workspace }
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>

  const say = (f: Fixture, author: UserPrincipalRef, text: string) =>
    createMessage(connection.db, f.workspace.id, f.topic.id, author, {
      ...sealedBody(text),
      idempotencyKey: crypto.randomUUID(),
      sender: author,
    })
  const seenBy = async (f: Fixture, reader: UserPrincipalRef) =>
    (
      await listGroupChannelMessagesForUser(connection.db, f.workspace.id, f.topic.id, reader, {})
    ).messages.map(textOf)
  const convert = (
    f: Fixture,
    selection: { agents?: { agentId: string; workspaceId: string }[]; humans?: string[] },
    options: { as?: UserPrincipalRef; expectedVersion?: number } = {}
  ) =>
    convertDirectConversationToGroup(
      connection.db,
      f.workspace.id,
      f.topic.id,
      options.as ?? f.owner,
      {
        expectedVersion: options.expectedVersion ?? f.topic.version,
        now: new Date().toISOString(),
        selection: { agents: selection.agents ?? [], humans: selection.humans ?? [] },
      }
    )
  const rowOf = async (channelId: string) => {
    const [row] = await connection.db
      .select()
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
    return row!
  }
  const admissionsOf = (channelId: string) =>
    connection.db
      .select()
      .from(schema.groupAdmissions)
      .where(eq(schema.groupAdmissions.channelId, channelId))

  test('keeps the channel and its history, founds its members and admits the selection from now', async () => {
    const f = await fixture()
    await say(f, f.owner, 'before the group')
    const converted = await convert(f, {
      agents: [{ agentId: f.helper.id, workspaceId: f.workspace.id }],
      humans: [f.member.userId],
    })

    // The name came from the first message, which the member who joins now cannot read.
    expect(converted.channel).toMatchObject({ id: f.topic.id, kind: 'group', title: 'New group' })
    expect(converted.channel.version).toBeGreaterThan(f.topic.version)
    expect(converted.channel.participants).toHaveLength(4)
    expect(converted.channel.participants).toEqual(
      expect.arrayContaining([
        { kind: 'user', userId: f.owner.userId },
        { kind: 'user', userId: f.member.userId },
        { agentId: f.lead.id, kind: 'agent' },
        { agentId: f.helper.id, kind: 'agent' },
      ])
    )
    const row = await rowOf(f.topic.id)
    expect(row).toMatchObject({ agentId: null, kind: 'group', visibility: 'participants' })

    // Founders keep everything they could read; newcomers start after the frontier.
    const roster = await loadGroupRoster(connection.db, f.workspace.id, f.topic.id)
    const joinOf = (key: string) =>
      roster.find(({ participant }) =>
        participant.kind === 'user' ? participant.userId === key : participant.agentId === key
      )?.joinPoint.joinedSequence
    expect(joinOf(f.owner.userId)).toBe(0)
    expect(joinOf(f.lead.id)).toBe(0)
    expect(joinOf(f.member.userId)).toBe(row.latestMessageSequence + 1)
    expect(joinOf(f.helper.id)).toBe(row.latestMessageSequence + 1)

    await say(f, f.member, 'after the group')
    expect(await seenBy(f, f.owner)).toEqual(['before the group', 'after the group'])
    expect(await seenBy(f, f.member)).toEqual(['after the group'])
    const listed = await getChannelForUser(connection.db, f.workspace.id, f.topic.id, f.member)
    expect(listed.kind).toBe('group')

    const [event] = await connection.db
      .select()
      .from(schema.workspaceEvents)
      .where(
        and(
          eq(schema.workspaceEvents.workspaceId, f.workspace.id),
          eq(schema.workspaceEvents.eventType, 'channel.updated'),
          eq(schema.workspaceEvents.aggregateId, f.topic.id)
        )
      )
    expect(event?.payload).toMatchObject({
      channelId: f.topic.id,
      kind: 'group',
      previousKind: 'direct_agent',
      version: converted.channel.version,
    })
  })

  test('converting the default direct lane keeps its history and lets a fresh default lane open', async () => {
    const f = await fixture()
    const lane = await createDirectAgentChannel(connection.db, f.workspace.id, f.lead.id, f.owner)
    const laneFixture = { ...f, topic: lane }
    expect((await rowOf(lane.id)).idempotencyKey).toBe(`direct-agent:${f.lead.id}`)
    await say(laneFixture, f.owner, 'default lane history')
    const converted = await convert(laneFixture, { humans: [f.member.userId] })
    expect(converted.channel).toMatchObject({ id: lane.id, kind: 'group' })
    const groupRow = await rowOf(lane.id)
    expect(groupRow.idempotencyKey).toBe(`group-from-direct:${lane.id}`)

    const reopened = await createDirectAgentChannel(
      connection.db,
      f.workspace.id,
      f.lead.id,
      f.owner
    )
    expect(reopened.id).not.toBe(lane.id)
    expect(reopened).toMatchObject({ agentId: f.lead.id, kind: 'direct_agent' })
    expect((await rowOf(reopened.id)).idempotencyKey).toBe(`direct-agent:${f.lead.id}`)
    // Opening again is idempotent, and the group keeps its history.
    expect(
      (await createDirectAgentChannel(connection.db, f.workspace.id, f.lead.id, f.owner)).id
    ).toBe(reopened.id)
    expect(await seenBy(laneFixture, f.owner)).toEqual(['default lane history'])

    const [event] = await connection.db
      .select()
      .from(schema.workspaceEvents)
      .where(
        and(
          eq(schema.workspaceEvents.workspaceId, f.workspace.id),
          eq(schema.workspaceEvents.eventType, 'channel.updated'),
          eq(schema.workspaceEvents.aggregateId, lane.id)
        )
      )
    expect(event?.payload).toMatchObject({
      idempotencyKey: `group-from-direct:${lane.id}`,
      previousIdempotencyKey: `direct-agent:${f.lead.id}`,
      previousKind: 'direct_agent',
    })
  })

  test('a group converted earlier that still holds the default key does not block the default lane', async () => {
    const f = await fixture()
    const lane = await createDirectAgentChannel(connection.db, f.workspace.id, f.lead.id, f.owner)
    const laneFixture = { ...f, topic: lane }
    await say(laneFixture, f.owner, 'legacy history')
    await convert(laneFixture, { humans: [f.member.userId] })
    // Rows converted before the key move kept the default key.
    await connection.db
      .update(schema.channels)
      .set({ idempotencyKey: `direct-agent:${f.lead.id}` })
      .where(eq(schema.channels.id, lane.id))

    const reopened = await createDirectAgentChannel(
      connection.db,
      f.workspace.id,
      f.lead.id,
      f.owner
    )
    expect(reopened.id).not.toBe(lane.id)
    expect(reopened).toMatchObject({ agentId: f.lead.id, kind: 'direct_agent' })
    expect(
      (await createDirectAgentChannel(connection.db, f.workspace.id, f.lead.id, f.owner)).id
    ).toBe(reopened.id)
    expect(await rowOf(lane.id)).toMatchObject({ kind: 'group' })
    expect(await seenBy(laneFixture, f.owner)).toEqual(['legacy history'])
  })

  test('concurrent opens behind a legacy group that holds the default key agree on one lane', async () => {
    const f = await fixture()
    const lane = await createDirectAgentChannel(connection.db, f.workspace.id, f.lead.id, f.owner)
    const laneFixture = { ...f, topic: lane }
    await convert(laneFixture, { humans: [f.member.userId] })
    await connection.db
      .update(schema.channels)
      .set({ idempotencyKey: `direct-agent:${f.lead.id}` })
      .where(eq(schema.channels.id, lane.id))

    // Both callers miss the live lane, both hit the retained group, both take the fallback.
    const opens = await Promise.all(
      Array.from({ length: 4 }, () =>
        createDirectAgentChannel(connection.db, f.workspace.id, f.lead.id, f.owner)
      )
    )
    const ids = new Set(opens.map((opened) => opened.id))
    expect(ids.size).toBe(1)
    expect(opens[0]).toMatchObject({ agentId: f.lead.id, kind: 'direct_agent' })
    expect(opens[0]!.id).not.toBe(lane.id)
    const live = await connection.db
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(
        and(
          eq(schema.channels.workspaceId, f.workspace.id),
          eq(schema.channels.agentId, f.lead.id),
          eq(schema.channels.kind, 'direct_agent'),
          eq(schema.channels.lifecycleState, 'active')
        )
      )
    expect(live.map((row) => row.id).filter((id) => id !== f.topic.id)).toEqual([opens[0]!.id])
  })

  test('converting an explicit topic keeps its topic key', async () => {
    const f = await fixture()
    const before = (await rowOf(f.topic.id)).idempotencyKey
    await convert(f, { humans: [f.member.userId] })
    expect((await rowOf(f.topic.id)).idempotencyKey).toBe(before)
  })

  test('a member without group-management authority cannot convert their own conversation', async () => {
    const f = await fixture()
    const own = await createDirectAgentTopic(connection.db, f.workspace.id, f.lead.id, f.member, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Mine',
    })
    await expect(
      convertDirectConversationToGroup(connection.db, f.workspace.id, own.id, f.member, {
        expectedVersion: own.version,
        now: new Date().toISOString(),
        selection: { agents: [], humans: [f.owner.userId] },
      })
    ).rejects.toThrow('Channel unavailable')
    expect(await rowOf(own.id)).toMatchObject({ kind: 'direct_agent', version: own.version })
    expect(await admissionsOf(own.id)).toHaveLength(0)
  })

  test('an admin outside the conversation cannot convert it', async () => {
    const f = await fixture()
    await expect(convert(f, { humans: [f.member.userId] }, { as: f.admin })).rejects.toThrow(
      'Channel unavailable'
    )
    expect(await rowOf(f.topic.id)).toMatchObject({ kind: 'direct_agent' })
  })

  test('a stale version or an empty addition writes nothing', async () => {
    const f = await fixture()
    await expect(
      convert(f, { humans: [f.member.userId] }, { expectedVersion: f.topic.version + 1 })
    ).rejects.toThrow('Channel version conflict')
    await expect(convert(f, { humans: [f.owner.userId] })).rejects.toThrow('Invalid group request')
    expect(await rowOf(f.topic.id)).toMatchObject({
      agentId: f.lead.id,
      kind: 'direct_agent',
      version: f.topic.version,
    })
    expect(await admissionsOf(f.topic.id)).toHaveLength(0)
  })

  test('a group is not converted again', async () => {
    const f = await fixture()
    const converted = await convert(f, { humans: [f.member.userId] })
    await expect(
      convert(f, { humans: [f.admin.userId] }, { expectedVersion: converted.channel.version })
    ).rejects.toThrow('Channel participant policy conflict')
  })

  test('a conversation filed in a project keeps it, and the group follows that project’s visibility', async () => {
    const f = await fixture()
    const project = await createProject(connection.db, f.workspace.id, f.owner, {
      iconKey: 'engineering',
      name: 'Private launch',
    })
    const topic = await createDirectAgentTopic(connection.db, f.workspace.id, f.lead.id, f.owner, {
      idempotencyKey: crypto.randomUUID(),
      projectId: project.id,
      title: 'Launch inside a project',
    })
    const converted = await convertDirectConversationToGroup(
      connection.db,
      f.workspace.id,
      topic.id,
      f.owner,
      {
        expectedVersion: topic.version,
        now: new Date().toISOString(),
        selection: { agents: [], humans: [f.member.userId] },
      }
    )
    expect(converted.channel).toMatchObject({ id: topic.id, kind: 'group', projectId: project.id })
    expect(await rowOf(topic.id)).toMatchObject({
      agentId: null,
      kind: 'group',
      projectId: project.id,
    })

    const post = (author: UserPrincipalRef, text: string) =>
      postGroupChannelMessage(connection.db, f.workspace.id, topic.id, author, author, {
        message: { ...sealedBody(text), idempotencyKey: crypto.randomUUID() },
        mode: 'direct',
      })
    const listed = async (reader: UserPrincipalRef) =>
      (await listChannelsForUserPage(connection.db, f.workspace.id, reader)).channels.some(
        ({ id }) => id === topic.id
      )

    // A workspace project: every admitted member reads and posts.
    await post(f.member, 'open project')
    expect(await listed(f.member)).toBe(true)
    expect(await seenBy({ ...f, topic }, f.member)).toEqual(['open project'])

    // Members-only, and the member is not listed: the group reads as missing, though admitted.
    await setProjectVisibility(connection.db, f.workspace.id, project.id, f.owner, 'members')
    expect(await listed(f.member)).toBe(false)
    await expect(
      getChannelForUser(connection.db, f.workspace.id, topic.id, f.member)
    ).rejects.toThrow('Channel unavailable')
    await expect(seenBy({ ...f, topic }, f.member)).rejects.toThrow('Channel unavailable')
    await expect(post(f.member, 'hidden')).rejects.toThrow('Channel unavailable')
    // Owners and admins see every project; the owner still reads and posts.
    expect(await listed(f.owner)).toBe(true)
    await post(f.owner, 'still here')

    // A viewer of the project reads but cannot post; an editor posts.
    await setProjectMember(connection.db, f.workspace.id, project.id, f.owner, {
      role: 'viewer',
      userId: f.member.userId,
    })
    expect(await listed(f.member)).toBe(true)
    expect(await seenBy({ ...f, topic }, f.member)).toEqual(['open project', 'still here'])
    await expect(post(f.member, 'read only')).rejects.toThrow('Project read-only')
    await setProjectMember(connection.db, f.workspace.id, project.id, f.owner, {
      role: 'editor',
      userId: f.member.userId,
    })
    await post(f.member, 'editor')
    expect(await seenBy({ ...f, topic }, f.member)).toEqual([
      'open project',
      'still here',
      'editor',
    ])
  })

  test('a lead turn in a project-filed group is unavailable to a member who cannot see the project', async () => {
    const f = await fixture()
    const octy = await ensureWorkspaceLead(connection.db, f.workspace.id, f.owner)
    const project = await createProject(connection.db, f.workspace.id, f.owner, {
      iconKey: 'engineering',
      name: 'Private lead work',
    })
    const topic = await createDirectAgentTopic(connection.db, f.workspace.id, octy.id, f.owner, {
      idempotencyKey: crypto.randomUUID(),
      projectId: project.id,
      title: 'Lead in a project',
    })
    await convertDirectConversationToGroup(connection.db, f.workspace.id, topic.id, f.owner, {
      expectedVersion: topic.version,
      now: new Date().toISOString(),
      selection: { agents: [], humans: [f.member.userId] },
    })
    const { leadTurn } = await createLeadTurn(connection.db, f.workspace.id, topic.id, f.owner, {
      ...sealedPrompt('Plan it'),
      idempotencyKey: crypto.randomUUID(),
    })
    const readAs = (reader: UserPrincipalRef) =>
      withAuthorizedLeadTurn(
        connection.db,
        f.workspace.id,
        leadTurn.intentId,
        reader,
        false,
        async (_tx, intent) => intent.id
      )
    expect(await readAs(f.member)).toBe(leadTurn.intentId)
    await setProjectVisibility(connection.db, f.workspace.id, project.id, f.owner, 'members')
    await expect(readAs(f.member)).rejects.toThrow('Lead turn unavailable')
    expect(await readAs(f.owner)).toBe(leadTurn.intentId)
    await setProjectMember(connection.db, f.workspace.id, project.id, f.owner, {
      role: 'viewer',
      userId: f.member.userId,
    })
    expect(await readAs(f.member)).toBe(leadTurn.intentId)
  })
})
