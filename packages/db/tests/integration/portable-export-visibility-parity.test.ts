// The portable export proved each content ref with isContentRefVisible and read each group's
// participants with groupParticipantsInForce, a few statements per ref and per group. It now uses
// their set forms, filterVisibleContentRefIds and groupParticipantsInForceForChannels. This file
// holds each set form to the single form, kept as the oracle, over a workspace with every access
// case, and pins what an export and a complete read now cost.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { getContentRefForUser, updateContentRef } from '../../src/content-refs'
import {
  ChannelParticipantOverflowError,
  groupParticipantsInForce,
  groupParticipantsInForceForChannels,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { exportPortableWorkspace, readCompletePortableContent } from '../../src/portable-export'
import { filterVisibleContentRefIds, isContentRefVisible } from '../../src/project-access'
import {
  agents,
  channelParticipants,
  channels,
  contentRefs,
  groupAudienceGrants,
  groupEnlistmentGrants,
  messages,
  projectMembers,
  projects,
  tasks,
} from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { admitGroupMember, withdrawGroupUser } from '../fixtures/group-standing'
import { sealedBody } from '../fixtures/sealed-body'

const connectionUrl = process.env.DATABASE_URL

const describeParticipants = (participants: readonly unknown[]) =>
  participants.map((participant) => JSON.stringify(participant))

const bothForms = (labels: string[]) => ({ set: labels, single: labels })

// Count the statements a reader builds on its database, through its transactions.
function countingStatements<T extends object>(target: T, tally: { statements: number }): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      const value = Reflect.get(object, property, receiver)
      if (property === 'transaction')
        return (operation: (inner: T) => unknown, ...rest: unknown[]) =>
          (value as (...args: unknown[]) => unknown).call(
            object,
            (inner: T) => operation(countingStatements(inner, tally)),
            ...rest
          )
      if (['select', 'insert', 'update', 'delete', 'execute'].includes(String(property)))
        tally.statements += 1
      return typeof value === 'function' ? value.bind(object) : value
    },
  })
}

describe.skipIf(!connectionUrl)('portable export visibility: set form parity', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())
  const db = () => connection.db

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(db(), {
        credentialDigest: `export-parity-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 300_000),
      })
    ).principal
  }

  async function workspaceWith(owner: UserPrincipalRef, name: string) {
    return (
      await createWorkspaceWithOwner(db(), {
        idempotencyKey: crypto.randomUUID(),
        name,
        owner,
      })
    ).workspace.id
  }

  const channel = async (
    workspaceId: string,
    values: Partial<typeof channels.$inferInsert> & { title: string }
  ) =>
    (
      await db()
        .insert(channels)
        .values({
          idempotencyKey: crypto.randomUUID(),
          kind: 'group',
          visibility: 'workspace',
          workspaceId,
          ...values,
        })
        .returning()
    )[0]!

  const message = async (
    workspaceId: string,
    sender: UserPrincipalRef,
    values: Partial<typeof messages.$inferInsert> & { channelId: string }
  ) =>
    (
      await db()
        .insert(messages)
        .values({
          ...sealedBody('parity'),
          createPayloadHash: 'a'.repeat(64),
          idempotencyKey: crypto.randomUUID(),
          senderKind: 'user',
          senderUserId: sender.userId,
          workspaceId,
          ...values,
        })
        .returning()
    )[0]!

  const ref = async (workspaceId: string, values: Partial<typeof contentRefs.$inferInsert> = {}) =>
    (
      await db()
        .insert(contentRefs)
        .values({
          availability: 'offline',
          contentType: values.taskId ? 'task_objective' : 'message_body',
          digestSha256: 'b'.repeat(64),
          keyVersion: 1,
          revision: 1,
          schemaVersion: 1,
          sensitivity: 'sensitive',
          storagePolicy: 'local_authority',
          synchronizationPolicy: 'local_only',
          workspaceId,
          ...values,
        })
        .returning()
    )[0]!.id

  test('the set check admits exactly the content refs the single check admits', async () => {
    const owner = await user('owner')
    const member = await user('member')
    const editor = await user('editor')
    const viewer = await user('viewer')
    const participant = await user('participant')
    const stranger = await user('stranger')
    const workspaceId = await workspaceWith(owner, 'Content ref parity')
    for (const principal of [member, editor, viewer, participant])
      await addWorkspaceMembership(db(), workspaceId, principal, 'member')

    // A public project, and a members-only one the member and participant are not listed on.
    const [publicProject] = await db()
      .insert(projects)
      .values({ iconKey: 'folder', name: 'Public', sortOrder: 0, workspaceId })
      .returning()
    const [membersProject] = await db()
      .insert(projects)
      .values({
        iconKey: 'lock',
        name: 'Members',
        sortOrder: 1,
        visibility: 'members',
        workspaceId,
      })
      .returning()
    await db()
      .insert(projectMembers)
      .values([
        { projectId: membersProject!.id, role: 'editor', userId: owner.userId, workspaceId },
        { projectId: membersProject!.id, role: 'editor', userId: editor.userId, workspaceId },
        { projectId: membersProject!.id, role: 'viewer', userId: viewer.userId, workspaceId },
      ])

    const general = await channel(workspaceId, {
      kind: 'project',
      projectId: publicProject!.id,
      title: 'General',
    })
    const lane = await channel(workspaceId, {
      kind: 'project',
      projectId: membersProject!.id,
      title: 'Lane',
    })
    const privateChannel = await channel(workspaceId, {
      kind: 'project',
      projectId: publicProject!.id,
      title: 'Private',
      visibility: 'participants',
    })
    await db()
      .insert(channelParticipants)
      .values([
        { channelId: privateChannel.id, principalKind: 'user', userId: owner.userId, workspaceId },
        {
          channelId: privateChannel.id,
          principalKind: 'user',
          userId: participant.userId,
          workspaceId,
        },
      ])
    const archived = await channel(workspaceId, { lifecycleState: 'archived', title: 'Archived' })

    const inGeneral = await message(workspaceId, owner, { channelId: general.id })
    const root = await message(workspaceId, owner, { channelId: general.id })
    const threadReply = await message(workspaceId, member, {
      channelId: general.id,
      replyToMessageId: root.id,
      threadRootMessageId: root.id,
    })
    const inLane = await message(workspaceId, owner, { channelId: lane.id })
    // A reply that points into the members-only lane: its ancestry cannot be proven in general.
    const crossReply = await message(workspaceId, owner, {
      channelId: general.id,
      replyToMessageId: inLane.id,
    })
    // A thread reply whose root is itself a thread reply.
    const nestedThread = await message(workspaceId, owner, {
      channelId: general.id,
      threadRootMessageId: threadReply.id,
    })
    const inPrivate = await message(workspaceId, owner, { channelId: privateChannel.id })
    const inArchived = await message(workspaceId, owner, { channelId: archived.id })

    const task = async (projectId: string | null) =>
      (
        await db()
          .insert(tasks)
          .values({
            creatorUserId: owner.userId,
            idempotencyKey: crypto.randomUUID(),
            objective: 'Parity',
            projectId,
            title: 'Parity task',
            workspaceId,
          } as typeof tasks.$inferInsert)
          .returning()
      )[0]!.id
    const publicTask = await task(publicProject!.id)
    const membersTask = await task(membersProject!.id)
    const looseTask = await task(null)

    const foreignOwner = await user('foreign')
    const foreignWorkspace = await workspaceWith(foreignOwner, 'Foreign parity')
    const foreignChannel = await channel(foreignWorkspace, { title: 'Foreign' })
    const foreignMessage = await message(foreignWorkspace, foreignOwner, {
      channelId: foreignChannel.id,
    })

    const refs = {
      archived: await ref(workspaceId, { messageId: inArchived.id }),
      crossReply: await ref(workspaceId, { messageId: crossReply.id }),
      foreign: await ref(foreignWorkspace, { messageId: foreignMessage.id }),
      general: await ref(workspaceId, { messageId: inGeneral.id }),
      lane: await ref(workspaceId, { messageId: inLane.id }),
      looseTask: await ref(workspaceId, { taskId: looseTask }),
      membersTask: await ref(workspaceId, { taskId: membersTask }),
      missing: crypto.randomUUID(),
      nestedThread: await ref(workspaceId, { messageId: nestedThread.id }),
      private: await ref(workspaceId, { messageId: inPrivate.id }),
      privateField: await ref(workspaceId, { contentType: 'private_field' }),
      publicTask: await ref(workspaceId, { taskId: publicTask }),
      threadReply: await ref(workspaceId, { messageId: threadReply.id }),
    }
    const names = new Map(Object.entries(refs).map(([name, id]) => [id, name]))
    const ids = Object.values(refs)
    const matrix: Record<string, string[]> = {}
    for (const [name, principal] of Object.entries({
      editor,
      member,
      owner,
      participant,
      stranger,
      viewer,
    })) {
      const oracle = new Set<string>()
      for (const id of ids)
        if (
          await db().transaction((tx) => isContentRefVisible(tx, workspaceId, principal.userId, id))
        )
          oracle.add(id)
      const set = await db().transaction((tx) =>
        filterVisibleContentRefIds(tx, workspaceId, principal.userId, ids)
      )
      expect([name, [...set].toSorted()]).toEqual([name, [...oracle].toSorted()])
      matrix[name] = [...oracle].map((id) => names.get(id)!).toSorted()
    }
    // The fixture reaches each case, so equality is not two empty sets agreeing.
    const everyone = ['general', 'looseTask', 'privateField', 'publicTask', 'threadReply']
    expect(matrix.owner).toEqual([...everyone, 'lane', 'membersTask', 'private'].toSorted())
    expect(matrix.editor).toEqual([...everyone, 'lane', 'membersTask'].toSorted())
    expect(matrix.viewer).toEqual([...everyone, 'lane', 'membersTask'].toSorted())
    expect(matrix.participant).toEqual([...everyone, 'private'].toSorted())
    expect(matrix.member).toEqual(everyone.toSorted())
    expect(matrix.stranger).toEqual([])
  }, 120_000)

  test('refuses group content metadata outside an admission in force and its history', async () => {
    const owner = await user('history-owner')
    const revoked = await user('history-revoked')
    const expired = await user('history-expired')
    const late = await user('history-late')
    const outsider = await user('history-outsider')
    const workspaceId = await workspaceWith(owner, 'Group content history')
    for (const principal of [revoked, expired, late, outsider])
      await addWorkspaceMembership(db(), workspaceId, principal, 'admin')
    const group = await channel(workspaceId, { title: 'Group', visibility: 'participants' })
    const admit = (principal: UserPrincipalRef, joinedSequence = 0) =>
      admitGroupMember(db(), {
        channelId: group.id,
        joinedSequence,
        member: { userId: principal.userId },
        workspaceId,
      })
    for (const principal of [owner, revoked, expired]) await admit(principal)
    const earlier = await message(workspaceId, owner, { channelId: group.id })
    await admit(late, earlier.sequence + 1)
    const recent = await message(workspaceId, owner, { channelId: group.id })
    const replyToEarlier = await message(workspaceId, owner, {
      channelId: group.id,
      replyToMessageId: earlier.id,
    })
    const refs = {
      earlier: await ref(workspaceId, { messageId: earlier.id }),
      recent: await ref(workspaceId, { messageId: recent.id }),
      replyToEarlier: await ref(workspaceId, { messageId: replyToEarlier.id }),
    }
    const endGrant = (
      principal: UserPrincipalRef,
      values: Partial<typeof groupAudienceGrants.$inferInsert>
    ) =>
      db()
        .update(groupAudienceGrants)
        .set(values)
        .where(
          and(
            eq(groupAudienceGrants.channelId, group.id),
            eq(groupAudienceGrants.userId, principal.userId)
          )
        )
    await endGrant(revoked, { revokedAt: new Date().toISOString() })
    await endGrant(expired, { expiresAt: new Date(Date.now() - 60_000).toISOString() })

    const seen: Record<string, { set: string[]; single: string[] }> = {}
    for (const [name, principal] of Object.entries({ expired, late, outsider, owner, revoked })) {
      const set = await db().transaction((tx) =>
        filterVisibleContentRefIds(tx, workspaceId, principal.userId, Object.values(refs))
      )
      const single: string[] = []
      for (const [label, id] of Object.entries(refs))
        if (await getContentRefForUser(db(), workspaceId, id, principal)) single.push(label)
      seen[name] = {
        set: Object.entries(refs).flatMap(([label, id]) => (set.has(id) ? [label] : [])),
        single,
      }
    }
    expect(seen).toEqual({
      expired: bothForms([]),
      late: bothForms(['recent']),
      outsider: bothForms([]),
      owner: bothForms(['earlier', 'recent', 'replyToEarlier']),
      revoked: bothForms([]),
    })
    await expect(
      updateContentRef(db(), workspaceId, refs.recent, revoked, {
        availability: 'deleted',
        digestSha256: 'c'.repeat(64),
        expectedRevision: 1,
        keyVersion: 1,
        revision: 2,
      })
    ).rejects.toThrow('Content unavailable')
  }, 60_000)

  test('the set read gives every group the participants and bound refusal the single read gives', async () => {
    const owner = await user('group-owner')
    const member = await user('group-member')
    const leaver = await user('group-leaver')
    const revoked = await user('group-revoked')
    const workspaceId = await workspaceWith(owner, 'Group participant parity')
    for (const principal of [member, leaver, revoked])
      await addWorkspaceMembership(db(), workspaceId, principal, 'member')
    const [agent] = await db()
      .insert(agents)
      .values({ name: 'Helper', profileId: 'p', profileVersion: '1', workspaceId })
      .returning()
    const [retiredAgent] = await db()
      .insert(agents)
      .values({ name: 'Retired', profileId: 'p', profileVersion: '1', workspaceId })
      .returning()

    const groups = []
    for (let index = 0; index < 6; index += 1) {
      const group = await channel(workspaceId, { title: `Group ${index}` })
      groups.push(group)
      for (const principal of [owner, member, leaver, revoked])
        await admitGroupMember(db(), {
          channelId: group.id,
          member: { userId: principal.userId },
          workspaceId,
        })
      await admitGroupMember(db(), {
        channelId: group.id,
        member: { agentId: agent!.id },
        workspaceId,
      })
      if (index % 2 === 0)
        await admitGroupMember(db(), {
          channelId: group.id,
          member: { agentId: retiredAgent!.id },
          workspaceId,
        })
    }
    // Left, revoked, expired and not-yet-issued grants, each in some groups only.
    await withdrawGroupUser(db(), { channelId: groups[0]!.id, userId: leaver.userId })
    await withdrawGroupUser(db(), { channelId: groups[3]!.id, userId: leaver.userId })
    await db()
      .update(groupAudienceGrants)
      .set({ revokedAt: new Date().toISOString() })
      .where(
        and(
          eq(groupAudienceGrants.userId, revoked.userId),
          eq(groupAudienceGrants.channelId, groups[1]!.id)
        )
      )
    await db()
      .update(groupAudienceGrants)
      .set({ expiresAt: new Date(Date.now() - 60_000).toISOString() })
      .where(
        and(
          eq(groupAudienceGrants.userId, member.userId),
          eq(groupAudienceGrants.channelId, groups[2]!.id)
        )
      )
    await db()
      .update(groupEnlistmentGrants)
      .set({ issuedAt: new Date(Date.now() + 86_400_000).toISOString() })
      .where(
        and(
          eq(groupEnlistmentGrants.agentId, agent!.id),
          eq(groupEnlistmentGrants.channelId, groups[4]!.id)
        )
      )
    // A Retired agent's row is gone from its home: its enlistment proves nothing.
    await db()
      .update(agents)
      .set({ workspaceId: await workspaceWith(await user('elsewhere'), 'Elsewhere') })
      .where(eq(agents.id, retiredAgent!.id))
    // An archived group that never reached the grant model keeps its retained roster.
    const legacy = await channel(workspaceId, { lifecycleState: 'archived', title: 'Legacy' })
    await db()
      .insert(channelParticipants)
      .values({ channelId: legacy.id, principalKind: 'user', userId: owner.userId, workspaceId })
    // A group in another workspace is refused by the set read, which serves one workspace.
    const rows = await db()
      .select()
      .from(channels)
      .where(and(eq(channels.workspaceId, workspaceId), eq(channels.kind, 'group')))

    const distinct = new Set<string>()
    for (const limit of [undefined, 1, 4, 5, 6, 10_000]) {
      const options = limit === undefined ? {} : { authorizationRecordLimit: limit }
      const oracle = await (async () => {
        const result = new Map<string, string[]>()
        try {
          for (const row of rows)
            result.set(
              row.id,
              describeParticipants(await groupParticipantsInForce(db(), row, options))
            )
          return result
        } catch (error) {
          return (error as Error).name
        }
      })()
      const set = await groupParticipantsInForceForChannels(db(), workspaceId, rows, options).then(
        (result) =>
          new Map(
            [...result].map(([id, participants]) => [id, describeParticipants(participants)])
          ),
        (error: unknown) => (error as Error).name
      )
      expect([limit, set]).toEqual([limit, oracle])
      if (typeof oracle === 'string') distinct.add(oracle)
      else for (const participants of oracle.values()) distinct.add(participants.join('|'))
    }
    // Overflow and several different rosters were both reached.
    expect(distinct.has(new ChannelParticipantOverflowError().name)).toBe(true)
    expect(distinct.size).toBeGreaterThan(4)
  }, 120_000)

  const measureExport = async (groups: number, refs: number) => {
    const owner = await user(`count-${groups}-${refs}`)
    const workspaceId = await workspaceWith(owner, `Export count ${groups} ${refs}`)
    const general = await channel(workspaceId, { title: 'General' })
    await admitGroupMember(db(), {
      channelId: general.id,
      member: { userId: owner.userId },
      workspaceId,
    })
    for (let index = 0; index < groups; index += 1) {
      const group = await channel(workspaceId, { title: `Group ${index}` })
      await admitGroupMember(db(), {
        channelId: group.id,
        member: { userId: owner.userId },
        workspaceId,
      })
    }
    for (let index = 0; index < refs; index += 1) {
      const id = await ref(workspaceId)
      const posted = await message(workspaceId, owner, {
        bodyContentRefId: id,
        bodySealed: null,
        channelId: general.id,
      })
      await db().update(contentRefs).set({ messageId: posted.id }).where(eq(contentRefs.id, id))
    }
    const exported = { statements: 0 }
    const document = await exportPortableWorkspace(countingStatements(db(), exported), {
      principal: owner,
      workspaceId,
    })
    expect(document.content.contentRefs).toHaveLength(refs)
    const complete = { statements: 0 }
    await db().transaction((tx) =>
      readCompletePortableContent(countingStatements(tx, complete), workspaceId)
    )
    return { complete: complete.statements, exported: exported.statements }
  }

  test('an export costs the same however many content refs, and a complete read however many groups', async () => {
    const base = await measureExport(1, 1)
    const moreRefs = await measureExport(1, 13)
    const moreGroups = await measureExport(13, 1)
    // Twelve more refs used to cost 120 more statements across the requester read and the final
    // proof (265 against 145); twelve more groups cost a complete read 84 more (109 against 25).
    expect(moreRefs.exported).toBe(base.exported)
    expect(base.exported).toBeLessThanOrEqual(145)
    expect(moreGroups.complete).toBe(base.complete)
    expect(base.complete).toBeLessThanOrEqual(18)
  }, 180_000)
})
