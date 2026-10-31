import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  changeAgentProfile,
  createAgent,
  ensureWorkspaceLead,
  getAgentForUser,
  updateAgentPresentation,
} from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createDirectAgentChannel,
  createDirectAgentTopic,
  createMessage,
  listMessagesForUser,
} from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { createLeadTurn, getLatestLeadTurnForChannel } from '../../src/lead-turns'
import { readLeadTurnRuntime } from '../../src/lead-turn-runtime'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { ciphertextOf, sealedBody } from '../fixtures/sealed-body'

// Control Plane #931, acceptance 5: persona, drafts and independent native sessions stay
// usable while lead setup is blocked. A Control Plane readiness refusal stores nothing on the
// Adea side (apps/web/test/lead-turn-readiness-refusal.test.ts), so a blocked lead is a lead
// turn admitted with its saved message and no prepared runtime. These cases prove that every
// other product path keeps working from that exact state and leaves it untouched.
const databaseUrl = process.env.DATABASE_URL
describe.skipIf(!databaseUrl)(
  'lead setup blocked: persona, saved message and direct sessions',
  () => {
    let connection: DatabaseConnection
    beforeAll(() => {
      connection = createDatabase(databaseUrl!)
    })
    afterAll(() => connection.close())

    async function blockedLead() {
      const owner = await createTemporaryUserSession(connection.db, {
        credentialDigest: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
      })
      const { workspace } = await createWorkspaceWithOwner(connection.db, {
        name: 'Blocked lead fixture',
        owner: owner.principal,
        idempotencyKey: crypto.randomUUID(),
      })
      const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
      const topic = await createDirectAgentTopic(
        connection.db,
        workspace.id,
        lead.id,
        owner.principal,
        { title: 'Blocked lead', idempotencyKey: crypto.randomUUID() }
      )
      const admitted = await createLeadTurn(
        connection.db,
        workspace.id,
        topic.id,
        owner.principal,
        {
          ...sealedBody('Saved question for a blocked lead', 'prompt'),
          idempotencyKey: crypto.randomUUID(),
        }
      )
      return { owner, workspace, lead, topic, admitted }
    }

    // The retained lead state a blocked setup must never disturb.
    async function leadState(f: Awaited<ReturnType<typeof blockedLead>>) {
      return {
        turn: await getLatestLeadTurnForChannel(
          connection.db,
          f.workspace.id,
          f.topic.id,
          f.owner.principal
        ),
        runtime: await readLeadTurnRuntime(
          connection.db,
          f.workspace.id,
          f.admitted.leadTurn.intentId,
          f.owner.principal
        ),
        messages: (
          await listMessagesForUser(connection.db, f.workspace.id, f.topic.id, f.owner.principal)
        ).messages,
      }
    }

    test('the blocked lead keeps its saved message and has no prepared runtime', async () => {
      const f = await blockedLead()
      const state = await leadState(f)
      expect(state.turn).toMatchObject({
        intentId: f.admitted.leadTurn.intentId,
        messageId: f.admitted.message.id,
      })
      expect(state.messages.map((message) => message.id)).toEqual([f.admitted.message.id])
      expect(state.messages[0]).toMatchObject({
        bodySealed: { ciphertext: ciphertextOf('Saved question for a blocked lead') },
      })
      expect(state.runtime ?? {}).not.toHaveProperty('selectionRef')
      expect(state.runtime ?? {}).not.toHaveProperty('runtimeSessionId')
    })

    test('lead persona and customization change while setup is blocked; the saved message stays and a new turn uses the new persona', async () => {
      const f = await blockedLead()
      const before = await leadState(f)
      const opened = await getAgentForUser(
        connection.db,
        f.workspace.id,
        f.lead.id,
        f.owner.principal
      )
      const presented = await updateAgentPresentation(
        connection.db,
        f.workspace.id,
        f.lead.id,
        f.owner.principal,
        {
          expectedRevision: opened.revision,
          avatarRef: 'avatar:octy',
          characterRef: 'character:octy',
          name: 'Octy',
          presentationMetadata: { accent: 'teal' },
          roleSummary: 'Workspace lead',
        }
      )
      expect(presented).toMatchObject({
        id: f.lead.id,
        name: 'Octy',
        roleSummary: 'Workspace lead',
      })
      // Presentation is not part of the turn's pinned authority, so the blocked turn is unchanged.
      expect(await leadState(f)).toEqual(before)
      const persona = await changeAgentProfile(
        connection.db,
        f.workspace.id,
        f.lead.id,
        f.owner.principal,
        {
          expectedRevision: opened.profile.revision,
          profileId: opened.profile.id,
          profileVersion: `${opened.profile.version}-customized`,
        }
      )
      expect(persona).toMatchObject({
        id: f.lead.id,
        isWorkspaceLead: true,
        profile: { id: opened.profile.id, version: `${opened.profile.version}-customized` },
      })
      // The saved message survives the persona change.
      expect(
        (await listMessagesForUser(connection.db, f.workspace.id, f.topic.id, f.owner.principal))
          .messages
      ).toEqual(before.messages)
      // The blocked turn pinned the old profile, so it can never run under the changed persona.
      await expect(
        readLeadTurnRuntime(
          connection.db,
          f.workspace.id,
          f.admitted.leadTurn.intentId,
          f.owner.principal
        )
      ).rejects.toThrow('Lead turn version conflict')
      // A new turn is admitted under the customized persona.
      const next = await createLeadTurn(
        connection.db,
        f.workspace.id,
        f.topic.id,
        f.owner.principal,
        {
          ...sealedBody('Ask again with the customized lead', 'prompt'),
          idempotencyKey: crypto.randomUUID(),
        }
      )
      expect(next.leadTurn.intentId).not.toBe(f.admitted.leadTurn.intentId)
      expect(
        await getLatestLeadTurnForChannel(
          connection.db,
          f.workspace.id,
          f.topic.id,
          f.owner.principal
        )
      ).toMatchObject({ intentId: next.leadTurn.intentId, messageId: next.message.id })
    })

    test('a direct session with another agent runs while the lead is blocked and creates no lead turn', async () => {
      const f = await blockedLead()
      const before = await leadState(f)
      const agent = await createAgent(connection.db, f.workspace.id, f.owner.principal, {
        name: 'Native coder',
        profileId: 'software-engineer',
        profileVersion: '1.0.0',
      })
      const direct = await createDirectAgentChannel(
        connection.db,
        f.workspace.id,
        agent.id,
        f.owner.principal
      )
      const message = await createMessage(
        connection.db,
        f.workspace.id,
        direct.id,
        f.owner.principal,
        {
          ...sealedBody('Work directly while the lead is blocked'),
          idempotencyKey: crypto.randomUUID(),
          sender: f.owner.principal,
        }
      )
      expect(
        (await listMessagesForUser(connection.db, f.workspace.id, direct.id, f.owner.principal))
          .messages
      ).toEqual([message])
      // The direct channel has no lead authority at all, so no lead turn can exist on it.
      await expect(
        getLatestLeadTurnForChannel(connection.db, f.workspace.id, direct.id, f.owner.principal)
      ).rejects.toThrow('Lead turn unavailable')
      expect(await leadState(f)).toEqual(before)
    })
  }
)
