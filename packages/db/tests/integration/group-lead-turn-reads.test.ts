import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { archiveChannel, createDirectAgentTopic } from '../../src/conversations'
import {
  createGroupChannelWithGrants,
  groupCreationCandidatesFromGrants,
  postGroupChannelMessage,
  revokeGroupGrant,
  setGroupChannelParticipantsWithGrants,
  shareGroupHistory,
} from '../../src/group-channels'
import {
  claimTemporaryUserSessionForUser,
  createTemporaryUserSession,
  createUserWithAuthIdentity,
} from '../../src/identity'
import { readLeadTurnRollbackState } from '../../src/lead-turn-rollback'
import {
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  readLeadTurnRuntime,
  requestLeadTurnCancellation,
  resolveLeadTurnAuthority,
} from '../../src/lead-turn-runtime'
import {
  createLeadTurn,
  getLatestLeadTurnForChannel,
  getLeadTurnForUser,
  listRecentLeadTurnsForChannel,
} from '../../src/lead-turns'
import { setProjectMember, setProjectVisibility } from '../../src/project-sharing'
import { createProject } from '../../src/projects'
import * as schema from '../../src/schema'
import { getTaskForUser, listTasksForUser, recordLeadJobTasks } from '../../src/tasks'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody, sealedPrompt } from '../fixtures/sealed-body'

// Agent view's Threads read a conversation's lead turns, and each turn's child jobs, through the
// historical `read` boundary (adea-ai/adea#1825). A group's turns are readable only with the
// reader's own effective audience grant, and only for turns whose trigger the reader joined in time
// to see. Every refusal is the same "Lead turn unavailable" a missing turn gives, and each one is
// paired with a positive read on the same turn, so no refusal is vacuous.

const connectionUrl = process.env.DATABASE_URL
const ISSUED = '2026-10-01T00:00:00.000Z'
const NOW = '2026-10-08T12:00:00.000Z'
const LATER = '2026-10-08T13:00:00.000Z'
const UNAVAILABLE = 'Lead turn unavailable'

function T(name: string, fn: () => Promise<void>) {
  test(name, fn, 60_000)
}

function hexId(length: number): string {
  return [...crypto.getRandomValues(new Uint8Array(length))]
    .map((byte) => (byte % 16).toString(16))
    .join('')
}

const audience = (channelId: string, participant: UserPrincipalRef, grantId: string) => ({
  expiresAt: null,
  grantId,
  groupId: channelId,
  issuedAt: ISSUED,
  participant,
  revision: 1,
  revokedAt: null,
})

describe.skipIf(!connectionUrl)('group lead-turn reads (#1825)', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(() => connection.close())
  const db = () => connection.db

  async function user(label: string): Promise<UserPrincipalRef> {
    return (
      await createTemporaryUserSession(db(), {
        credentialDigest: `group-reads-${label}-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 120_000),
      })
    ).principal
  }

  /**
   * Owner and member hold audience grants; `outsider` is a workspace member outside the group and
   * `stranger` has no workspace membership. The owner addresses the group's lead once.
   */
  async function fixture() {
    const owner = await user('owner')
    const member = await user('member')
    const outsider = await user('outsider')
    const stranger = await user('stranger')
    const { workspace } = await createWorkspaceWithOwner(db(), {
      idempotencyKey: crypto.randomUUID(),
      name: 'Group reads',
      owner,
    })
    await addWorkspaceMembership(db(), workspace.id, member, 'member')
    await addWorkspaceMembership(db(), workspace.id, outsider, 'member')
    const lead = await ensureWorkspaceLead(db(), workspace.id, owner)
    const channelId = crypto.randomUUID()
    const enlistment = {
      agent: { agentId: lead.id, workspaceId: workspace.id },
      expiresAt: null,
      grantId: 'gra_lead',
      groupId: channelId,
      issuedAt: ISSUED,
      revision: 1,
      revokedAt: null,
    }
    await createGroupChannelWithGrants(db(), workspace.id, owner, {
      candidates: groupCreationCandidatesFromGrants(workspace.id, {
        audienceGrants: [
          audience(channelId, owner, 'gra_owner'),
          audience(channelId, member, 'gra_member'),
        ],
        enlistmentGrants: [enlistment],
      }),
      channelId,
      idempotencyKey: crypto.randomUUID(),
      now: NOW,
      title: 'Group',
    })
    const addressLead = async (poster: UserPrincipalRef, text: string) => {
      const posted = await postGroupChannelMessage(
        db(),
        workspace.id,
        channelId,
        poster,
        poster,
        {
          lead: { ...sealedBody(text, 'prompt'), idempotencyKey: crypto.randomUUID() },
          mode: 'lead',
        },
        { now: NOW }
      )
      return { intentId: posted.leadTurn.intentId, messageId: posted.message.id }
    }
    /** Adds `latecomer` to the roster: they join at the channel's current message frontier. */
    const join = async (latecomer: UserPrincipalRef) => {
      await addWorkspaceMembership(db(), workspace.id, latecomer, 'member')
      const [channel] = await db()
        .select({ version: schema.channels.version })
        .from(schema.channels)
        .where(eq(schema.channels.id, channelId))
      await setGroupChannelParticipantsWithGrants(db(), workspace.id, channelId, owner, {
        candidates: groupCreationCandidatesFromGrants(workspace.id, {
          audienceGrants: [
            audience(channelId, owner, 'gra_owner'),
            audience(channelId, member, 'gra_member'),
            audience(channelId, latecomer, 'gra_late'),
          ],
          enlistmentGrants: [enlistment],
        }),
        expectedVersion: channel!.version,
        now: NOW,
      })
    }
    const first = await addressLead(owner, 'first')
    return { addressLead, channelId, first, join, member, outsider, owner, stranger, workspace }
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>
  type Turn = Fixture['first']

  /** Records a canonical dispatch binding as the claim holder, so the turn has child jobs to read. */
  async function bind(f: Fixture, turn: Turn) {
    const { controlPlaneWorkspaceId } = await resolveLeadTurnAuthority(
      db(),
      f.workspace.id,
      turn.intentId,
      f.owner,
      'effect'
    )
    const upper = (length: number) => hexId(length).toUpperCase()
    const ids = {
      attemptId: `att_${upper(26)}`,
      dispatchId: `dispatch_${hexId(32)}`,
      executionId: `exe_${upper(26)}`,
      runtimeSessionId: `ses_${upper(26)}`,
    }
    const selection = {
      attemptId: ids.attemptId,
      executionId: ids.executionId,
      expiresAt: '2027-01-01T00:00:00.000Z',
      intentId: turn.intentId,
      preparationRef: `prep_${'c'.repeat(32)}`,
      selectionRef: `msel_${'c'.repeat(32)}`,
      selectionRevision: 1,
      workspaceId: controlPlaneWorkspaceId,
    }
    await prepareLeadTurnRuntime(db(), f.workspace.id, turn.intentId, f.owner, selection)
    await markLeadTurnDispatchPending(db(), f.workspace.id, turn.intentId, f.owner, selection)
    await observeLeadTurnRuntime(db(), f.workspace.id, turn.intentId, f.owner, {
      attemptId: ids.attemptId,
      dispatchId: ids.dispatchId,
      executionId: ids.executionId,
      intentId: turn.intentId,
      observedAt: NOW,
      runtimeSessionId: ids.runtimeSessionId,
      state: 'running',
    })
    return ids.dispatchId
  }

  /**
   * Every historical read a Threads row and its child jobs take: the turn by its message, the
   * channel list and latest, the read authority the children call is made under, the stored
   * runtime binding (the dispatch the children hang off) and the rollback state.
   */
  async function expectReads(f: Fixture, who: UserPrincipalRef, turn: Turn, dispatchId?: string) {
    expect((await getLeadTurnForUser(db(), f.workspace.id, turn.messageId, who))?.intentId).toBe(
      turn.intentId
    )
    expect(
      (await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, who, 20)).map(
        (receipt) => receipt.intentId
      )
    ).toContain(turn.intentId)
    expect(
      (await resolveLeadTurnAuthority(db(), f.workspace.id, turn.intentId, who)).intentId
    ).toBe(turn.intentId)
    const runtime = await readLeadTurnRuntime(db(), f.workspace.id, turn.intentId, who)
    if (dispatchId) expect(runtime?.dispatchId).toBe(dispatchId)
    expect((await readLeadTurnRollbackState(db(), f.workspace.id, turn.intentId, who)).fenced).toBe(
      false
    )
  }

  /** The same reads, each refused exactly as a missing turn is. */
  async function expectRefused(f: Fixture, who: UserPrincipalRef, turn: Turn) {
    await expect(getLeadTurnForUser(db(), f.workspace.id, turn.messageId, who)).rejects.toThrow(
      UNAVAILABLE
    )
    await expect(
      resolveLeadTurnAuthority(db(), f.workspace.id, turn.intentId, who)
    ).rejects.toThrow(UNAVAILABLE)
    await expect(readLeadTurnRuntime(db(), f.workspace.id, turn.intentId, who)).rejects.toThrow(
      UNAVAILABLE
    )
    await expect(
      readLeadTurnRollbackState(db(), f.workspace.id, turn.intentId, who)
    ).rejects.toThrow(UNAVAILABLE)
  }

  async function expectListRefused(f: Fixture, who: UserPrincipalRef) {
    await expect(
      listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, who, 20)
    ).rejects.toThrow(UNAVAILABLE)
    await expect(
      getLatestLeadTurnForChannel(db(), f.workspace.id, f.channelId, who)
    ).rejects.toThrow(UNAVAILABLE)
  }

  T('a turn stays readable when a guest in its group signs in to an account', async () => {
    const f = await fixture()
    const signIn = async (guest: UserPrincipalRef) => {
      const [session] = await db()
        .select({ credentialDigest: schema.temporaryUserSessions.credentialDigest })
        .from(schema.temporaryUserSessions)
        .where(eq(schema.temporaryUserSessions.userId, guest.userId))
      const account = await createUserWithAuthIdentity(db(), {
        identity: { provider: 'better-auth', subject: crypto.randomUUID() },
      })
      return claimTemporaryUserSessionForUser(db(), {
        credentialDigest: session!.credentialDigest,
        target: account,
      })
    }
    const read = async (reader: UserPrincipalRef) =>
      (await getLeadTurnForUser(db(), f.workspace.id, f.first.messageId, reader)).intentId
    const member = await signIn(f.member)
    expect(await read(f.owner)).toBe(f.first.intentId)
    expect(await read(member)).toBe(f.first.intentId)

    // The person who asked signs in too: the turn is theirs under the account, and may still run.
    const owner = await signIn(f.owner)
    expect(await read(owner)).toBe(f.first.intentId)
    expect(await read(member)).toBe(f.first.intentId)
    await resolveLeadTurnAuthority(db(), f.workspace.id, f.first.intentId, owner, 'effect')
    await expect(read(f.owner)).rejects.toThrow(UNAVAILABLE)
    await expect(read(f.outsider)).rejects.toThrow(UNAVAILABLE)
  })

  T('a job is on the board for exactly the people who may read its turn', async () => {
    const f = await fixture()
    const latecomer = await user('board-latecomer')
    await f.join(latecomer)
    const later = await f.addressLead(f.owner, 'later')
    const turns = [f.first, later]
    for (const [index, turn] of turns.entries())
      await recordLeadJobTasks(db(), f.workspace.id, f.owner, turn.intentId, [
        {
          childExecutionId: `exe_${String(index).padStart(26, '0')}`,
          delegationId: `dlg_${String(index).padStart(26, '0')}`,
          role: 'reviewer',
          state: 'running',
        },
      ])
    const listed = async (who: UserPrincipalRef) =>
      (await listTasksForUser(db(), f.workspace.id, who)).map((task) => task.job?.intentId)
    const [firstTask] = await listTasksForUser(db(), f.workspace.id, f.owner)
    for (const who of [f.owner, f.member])
      expect(await listed(who)).toEqual(turns.map((turn) => turn.intentId))
    // The latecomer joined after the first turn, so only the later one's job is theirs to see.
    expect(await listed(latecomer)).toEqual([later.intentId])
    expect(await getTaskForUser(db(), f.workspace.id, firstTask!.id, latecomer)).toBeNull()
    expect(await listed(f.outsider)).toEqual([])
    await revokeGroupGrant(db(), f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_member',
      kind: 'audience',
      revokedAt: LATER,
    })
    expect(await listed(f.member)).toEqual([])
    expect(await getTaskForUser(db(), f.workspace.id, firstTask!.id, f.member)).toBeNull()
  })

  T(
    'a granted member reads the turns and their child-job binding, before and after dispatch',
    async () => {
      const f = await fixture()
      for (const who of [f.owner, f.member]) await expectReads(f, who, f.first)
      const dispatchId = await bind(f, f.first)
      for (const who of [f.owner, f.member]) await expectReads(f, who, f.first, dispatchId)
      const second = await f.addressLead(f.owner, 'second')
      expect(
        (await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, f.member, 20)).map(
          (receipt) => receipt.intentId
        )
      ).toEqual([second.intentId, f.first.intentId])
      expect(
        (await getLatestLeadTurnForChannel(db(), f.workspace.id, f.channelId, f.owner))?.intentId
      ).toBe(second.intentId)
    }
  )

  T(
    'reading grants no effect: a reader who is not the claim holder still cannot bind or cancel',
    async () => {
      const f = await fixture()
      await bind(f, f.first)
      await expectReads(f, f.member, f.first)
      for (const purpose of ['cancel', 'effect'] as const)
        await expect(
          resolveLeadTurnAuthority(db(), f.workspace.id, f.first.intentId, f.member, purpose)
        ).rejects.toThrow(UNAVAILABLE)
      await expect(
        requestLeadTurnCancellation(db(), f.workspace.id, f.first.intentId, f.member)
      ).rejects.toThrow(UNAVAILABLE)
    }
  )

  T('a workspace member outside the group and a non-member are refused every read', async () => {
    const f = await fixture()
    await bind(f, f.first)
    await expectReads(f, f.member, f.first)
    for (const who of [f.outsider, f.stranger]) {
      await expectRefused(f, who, f.first)
      await expectListRefused(f, who)
    }
  })

  T('a revoked audience grant refuses every read at once; other grants keep reading', async () => {
    const f = await fixture()
    await bind(f, f.first)
    await expectReads(f, f.member, f.first)
    await revokeGroupGrant(db(), f.workspace.id, f.channelId, f.owner, {
      grantId: 'gra_member',
      kind: 'audience',
      revokedAt: LATER,
    })
    await expectRefused(f, f.member, f.first)
    await expectListRefused(f, f.member)
    await expectReads(f, f.owner, f.first)
  })

  T('a granted member whose workspace membership ends is refused', async () => {
    const f = await fixture()
    await expectReads(f, f.member, f.first)
    await db()
      .delete(schema.workspaceMemberships)
      .where(eq(schema.workspaceMemberships.userId, f.member.userId))
    await expectRefused(f, f.member, f.first)
    await expectListRefused(f, f.member)
  })

  T(
    'a latecomer reads only turns at or after their join point; earlier turns stay hidden',
    async () => {
      const f = await fixture()
      const latecomer = await user('latecomer')
      await f.join(latecomer)
      // Before any post-join turn the list is empty rather than refused, and the earlier turn reads
      // exactly like a missing one.
      expect(
        await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, latecomer, 20)
      ).toEqual([])
      expect(await getLatestLeadTurnForChannel(db(), f.workspace.id, f.channelId, latecomer)).toBe(
        null
      )
      await expectRefused(f, latecomer, f.first)
      const after = await f.addressLead(f.owner, 'after join')
      const dispatchId = await bind(f, after)
      await expectReads(f, latecomer, after, dispatchId)
      expect(
        (await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, latecomer, 20)).map(
          (receipt) => receipt.intentId
        )
      ).toEqual([after.intentId])
      // The original members still see both, so the hidden turn is hidden only for the latecomer.
      expect(
        (await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, f.member, 20)).map(
          (receipt) => receipt.intentId
        )
      ).toEqual([after.intentId, f.first.intentId])
      // A hidden earlier turn does not use up the limit for the latecomer either.
      expect(
        (await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, latecomer, 1)).map(
          (receipt) => receipt.intentId
        )
      ).toEqual([after.intentId])
    }
  )

  T('a share from before a remove-and-readmit does not reopen earlier turns (#1178)', async () => {
    const f = await fixture()
    const latecomer = await user('readmitted')
    await f.join(latecomer)
    await expectRefused(f, latecomer, f.first)
    await shareGroupHistory(db(), f.workspace.id, f.channelId, f.owner, {
      expiresAt: null,
      grantId: 'grs_late_history',
      groupId: f.channelId,
      issuedAt: ISSUED,
      participant: latecomer,
      revision: 1,
      revokedAt: null,
      scope: 'earlier_history',
    })
    // The share opens the earlier turn while this admission lasts.
    await expectReads(f, latecomer, f.first)

    const roster = async (audienceGrants: ReturnType<typeof audience>[], now: string) => {
      const [channel] = await db()
        .select({ version: schema.channels.version })
        .from(schema.channels)
        .where(eq(schema.channels.id, f.channelId))
      const [lead] = await db()
        .select()
        .from(schema.groupEnlistmentGrants)
        .where(eq(schema.groupEnlistmentGrants.channelId, f.channelId))
      await setGroupChannelParticipantsWithGrants(db(), f.workspace.id, f.channelId, f.owner, {
        candidates: groupCreationCandidatesFromGrants(f.workspace.id, {
          audienceGrants,
          enlistmentGrants: [
            {
              agent: { agentId: lead!.agentId!, workspaceId: f.workspace.id },
              expiresAt: null,
              grantId: lead!.grantId,
              groupId: f.channelId,
              issuedAt: lead!.issuedAt,
              revision: lead!.revision,
              revokedAt: null,
            },
          ],
        }),
        expectedVersion: channel!.version,
        now,
      })
    }
    const kept = [
      audience(f.channelId, f.owner, 'gra_owner'),
      audience(f.channelId, f.member, 'gra_member'),
    ]
    // Removed, then readmitted with a fresh revision issued later.
    await roster(kept, NOW)
    await roster(
      [...kept, { ...audience(f.channelId, latecomer, 'gra_late'), issuedAt: LATER, revision: 2 }],
      LATER
    )
    // The old share belonged to the earlier admission: the earlier turn reads as missing again.
    await expectRefused(f, latecomer, f.first)
    await expectReads(f, f.member, f.first)
  })

  T('an archived group refuses every read, for its members too', async () => {
    const f = await fixture()
    await expectReads(f, f.member, f.first)
    const [channel] = await db()
      .select({ version: schema.channels.version })
      .from(schema.channels)
      .where(eq(schema.channels.id, f.channelId))
    await archiveChannel(db(), f.workspace.id, f.channelId, f.owner, channel!.version)
    for (const who of [f.owner, f.member]) {
      await expectRefused(f, who, f.first)
      await expectListRefused(f, who)
    }
  })

  T('1:1 and project channels keep their existing read rule', async () => {
    const f = await fixture()
    const lead = await ensureWorkspaceLead(db(), f.workspace.id, f.owner)
    const topic = await createDirectAgentTopic(db(), f.workspace.id, lead.id, f.owner, {
      title: 'Direct',
      idempotencyKey: crypto.randomUUID(),
    })
    const admitted = await createLeadTurn(db(), f.workspace.id, topic.id, f.owner, {
      ...sealedPrompt('direct'),
      idempotencyKey: crypto.randomUUID(),
    })
    expect(
      (await listRecentLeadTurnsForChannel(db(), f.workspace.id, topic.id, f.owner, 20)).map(
        (receipt) => receipt.intentId
      )
    ).toEqual([admitted.leadTurn.intentId])
    // The direct rule is the participant check: a workspace member who is not a participant, even
    // one granted in a group, reads nothing here.
    await expect(
      listRecentLeadTurnsForChannel(db(), f.workspace.id, topic.id, f.member, 20)
    ).rejects.toThrow(UNAVAILABLE)
    await expect(
      resolveLeadTurnAuthority(db(), f.workspace.id, admitted.leadTurn.intentId, f.member)
    ).rejects.toThrow(UNAVAILABLE)
    // A project channel never carries lead turns, for any reader.
    const project = await createProject(db(), f.workspace.id, f.owner, {
      iconKey: 'engineering',
      name: 'Engineering',
    })
    const [projectChannel] = await db()
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.projectId, project.id))
    for (const who of [f.owner, f.member])
      await expect(
        listRecentLeadTurnsForChannel(db(), f.workspace.id, projectChannel!.id, who, 20)
      ).rejects.toThrow(UNAVAILABLE)
  })

  T('a group filed in a members-only project is read only by people on the project', async () => {
    const f = await fixture()
    const project = await createProject(db(), f.workspace.id, f.owner, {
      iconKey: 'folder',
      name: 'Filed group',
    })
    await db()
      .update(schema.channels)
      .set({ projectId: project.id })
      .where(eq(schema.channels.id, f.channelId))
    const recent = async (who: UserPrincipalRef) =>
      (await listRecentLeadTurnsForChannel(db(), f.workspace.id, f.channelId, who, 20)).map(
        (receipt) => receipt.intentId
      )
    expect(await recent(f.member)).toEqual([f.first.intentId])
    await setProjectVisibility(db(), f.workspace.id, project.id, f.owner, 'members')
    await expect(recent(f.member)).rejects.toThrow(UNAVAILABLE)
    await expect(
      resolveLeadTurnAuthority(db(), f.workspace.id, f.first.intentId, f.member)
    ).rejects.toThrow(UNAVAILABLE)
    expect(await recent(f.owner)).toEqual([f.first.intentId])
    await setProjectMember(db(), f.workspace.id, project.id, f.owner, {
      role: 'viewer',
      userId: f.member.userId,
    })
    expect(await recent(f.member)).toEqual([f.first.intentId])
  })
})
