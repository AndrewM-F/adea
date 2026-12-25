// The turns that wait on a person are found among their own conversations: other people's busier
// private chats must not use up the list before it is narrowed to the reader.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import type { UserPrincipalRef } from '@adea-ai/types'
import { eq } from 'drizzle-orm'

import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createDirectAgentTopic, createMessage } from '../../src/conversations'
import { createUserWithAuthIdentity } from '../../src/identity'
import {
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
} from '../../src/lead-turn-runtime'
import {
  createLeadTurn,
  listAwaitingLeadTurnsForUser,
  readFollowedLeadTurns,
} from '../../src/lead-turns'
import { agents, workspaces } from '../../src/schema'
import { addWorkspaceMembership, createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'
import { leadTurnRuntimePin } from './lead-turn-runtime-pin'

const connectionUrl = process.env.DATABASE_URL

describe.skipIf(!connectionUrl)('turns waiting on a person in a busy workspace', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  /** A workspace and a maker of conversations whose latest turn waits on a person. */
  async function busyWorkspace() {
    const db = connection.db
    const person = () =>
      createUserWithAuthIdentity(db, {
        identity: { provider: 'better-auth', subject: `alt-${crypto.randomUUID()}` },
        profile: { displayName: 'Person' },
      })
    const [reader, colleague] = [await person(), await person()]
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Busy',
      owner: reader,
    })
    await addWorkspaceMembership(db, workspace.id, colleague, 'admin')
    const lead = await ensureWorkspaceLead(db, workspace.id, reader)
    const [canonical] = await db.select().from(workspaces).where(eq(workspaces.id, workspace.id))
    const waitingTurn = async (principal: UserPrincipalRef) => {
      const chat = await createDirectAgentTopic(db, workspace.id, lead.id, principal, {
        idempotencyKey: crypto.randomUUID(),
        title: 'Chat',
      })
      const { leadTurn } = await createLeadTurn(db, workspace.id, chat.id, principal, {
        ...sealedBody('Coordinate this.', 'prompt'),
        idempotencyKey: crypto.randomUUID(),
      })
      const token = crypto.randomUUID().replaceAll('-', '').slice(0, 26).toUpperCase()
      const pin = {
        workspaceId: canonical!.controlPlaneWorkspaceId,
        intentId: leadTurn.intentId,
        executionId: `exe_${token}`,
        attemptId: `att_${token}`,
        selectionRef: `msel_${'a'.repeat(32)}`,
        selectionRevision: 1,
        preparationRef: `prep_${'b'.repeat(32)}`,
        expiresAt: new Date(Date.now() + 300_000).toISOString(),
      }
      await prepareLeadTurnRuntime(db, workspace.id, leadTurn.intentId, principal, pin)
      await markLeadTurnDispatchPending(db, workspace.id, leadTurn.intentId, principal, pin)
      await observeLeadTurnRuntime(db, workspace.id, leadTurn.intentId, principal, {
        schemaVersion: 'pi-lead-dispatch/v1',
        intentId: leadTurn.intentId,
        dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
        executionId: pin.executionId,
        attemptId: pin.attemptId,
        runtimeSessionId: `ses_${token}`,
        state: 'awaiting_input',
        observedAt: new Date().toISOString(),
      })
      return { channelId: chat.id, intentId: leadTurn.intentId }
    }
    const listed = async (principal: UserPrincipalRef, limit = 1) =>
      (await listAwaitingLeadTurnsForUser(db, workspace.id, principal, limit)).map(
        ({ intentId }) => intentId
      )
    return { colleague, db, listed, reader, waitingTurn, workspace }
  }

  test('a colleague’s newer private turn does not push the reader’s own off the list', async () => {
    const { colleague, listed, reader, waitingTurn } = await busyWorkspace()
    const mine = await waitingTurn(reader)
    const theirs = await waitingTurn(colleague)

    expect(await listed(reader)).toEqual([mine.intentId])
    expect(await listed(colleague)).toEqual([theirs.intentId])
  })

  test('the conversation with the latest message comes first, not the one last created', async () => {
    const { db, listed, reader, waitingTurn, workspace } = await busyWorkspace()
    const older = await waitingTurn(reader)
    const newer = await waitingTurn(reader)
    expect(await listed(reader, 2)).toEqual([newer.intentId, older.intentId])

    await createMessage(db, workspace.id, older.channelId, reader, {
      ...sealedBody('Any news?'),
      idempotencyKey: crypto.randomUUID(),
      sender: reader,
    })
    expect(await listed(reader, 2)).toEqual([older.intentId, newer.intentId])
    // The list is cut after ordering, so the busiest conversation is the one that stays.
    expect(await listed(reader)).toEqual([older.intentId])
  })
  test('a finished turn does not answer for a later message the reader is refused', async () => {
    const db = connection.db
    const reader = await createUserWithAuthIdentity(db, {
      identity: { provider: 'better-auth', subject: `alt-${crypto.randomUUID()}` },
      profile: { displayName: 'Person' },
    })
    const { workspace } = await createWorkspaceWithOwner(db, {
      idempotencyKey: crypto.randomUUID(),
      name: 'Changed',
      owner: reader,
    })
    const lead = await ensureWorkspaceLead(db, workspace.id, reader)
    const chat = await createDirectAgentTopic(db, workspace.id, lead.id, reader, {
      idempotencyKey: crypto.randomUUID(),
      title: 'Chat',
    })
    const send = async () =>
      (
        await createLeadTurn(db, workspace.id, chat.id, reader, {
          ...sealedBody('Coordinate this.', 'prompt'),
          idempotencyKey: crypto.randomUUID(),
        })
      ).leadTurn.intentId
    const { binding, pin } = await leadTurnRuntimePin(db, workspace.id, await send())
    await prepareLeadTurnRuntime(db, workspace.id, pin.intentId, reader, pin)
    await markLeadTurnDispatchPending(db, workspace.id, pin.intentId, reader, pin)
    const observe = (state: 'running' | 'completed') =>
      observeLeadTurnRuntime(db, workspace.id, pin.intentId, reader, {
        ...binding,
        schemaVersion: 'pi-lead-dispatch/v1',
        state,
        observedAt: new Date().toISOString(),
      })
    await observe('running')
    // A second message waits, and the agent is changed before it starts: it can no longer be read.
    await send()
    await db.update(agents).set({ profileRevision: 99 }).where(eq(agents.id, lead.id))
    const latest = async () =>
      (await readFollowedLeadTurns(db, workspace.id, reader, [chat.id])).latest
    expect(await latest()).toEqual([
      { channelId: chat.id, turn: { intentId: pin.intentId, state: 'running' } },
    ])
    await observe('completed')
    expect(await latest()).toEqual([])
  })
})
