import { publishLeadChildTerminal } from '../../src/lead-child-publications'
import { sealedAnswer } from '../fixtures/sealed-answer'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { createHash } from 'node:crypto'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { archiveChannel, createDirectAgentTopic } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import {
  markLeadTurnDispatchPending,
  observeLeadTurnRuntime,
  prepareLeadTurnRuntime,
  publishLeadTurnResult,
  readLeadTurnRuntime,
} from '../../src/lead-turn-runtime'
import { createLeadTurn } from '../../src/lead-turns'
import {
  retainLeadPublicationRefusal,
  readLeadPublicationRefusals,
} from '../../src/lead-publication-refusals'
import {
  workspaces,
  workspaceMemberships,
  leadPublicationRefusals,
  channelParticipants,
  leadChildPublications,
  leadTurnRuntime,
} from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { sealedBody } from '../fixtures/sealed-body'
const databaseUrl = process.env.DATABASE_URL
// Requires the final numbered migration; never creates or migrates a database itself.
describe.skipIf(!databaseUrl)('durable publication refusal outcomes', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(databaseUrl!)
  })
  afterAll(async () => {
    await connection?.close()
  })
  async function fixture(includeSecondParticipant = false) {
    const token = crypto
      .randomUUID()
      .replaceAll('-', '')
      .slice(0, 26)
      .toUpperCase()
      .replace(/[ILOU]/g, '0')
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'Child terminal receipt',
      owner: owner.principal,
      idempotencyKey: crypto.randomUUID(),
    })
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, owner.principal)
    const topic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      lead.id,
      owner.principal,
      { title: 'Child terminal receipt', idempotencyKey: crypto.randomUUID() }
    )
    const second = includeSecondParticipant
      ? await createTemporaryUserSession(connection.db, {
          credentialDigest: crypto.randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        })
      : undefined
    if (second) {
      await connection.db.insert(workspaceMemberships).values({
        workspaceId: workspace.id,
        userId: second.principal.userId,
        role: 'member',
      })
      await connection.db.insert(channelParticipants).values({
        workspaceId: workspace.id,
        channelId: topic.id,
        principalKind: 'user',
        userId: second.principal.userId,
      })
    }
    const admitted = await createLeadTurn(connection.db, workspace.id, topic.id, owner.principal, {
      ...sealedBody('Start one child', 'prompt'),
      idempotencyKey: crypto.randomUUID(),
    })
    const [canonicalWorkspace] = await connection.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspace.id))
    const pin = {
      workspaceId: canonicalWorkspace!.controlPlaneWorkspaceId,
      intentId: admitted.leadTurn.intentId,
      executionId: `exe_${token}`,
      attemptId: `att_${token}`,
      selectionRef: `msel_${'a'.repeat(32)}`,
      selectionRevision: 1,
      preparationRef: `prep_${'b'.repeat(32)}`,
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
    }
    const binding = {
      intentId: pin.intentId,
      dispatchId: `dispatch_${crypto.randomUUID().replaceAll('-', '')}`,
      executionId: pin.executionId,
      attemptId: pin.attemptId,
      runtimeSessionId: `ses_${token}`,
    }
    const deviceId = `rnr_${token}`
    await prepareLeadTurnRuntime(
      connection.db,
      workspace.id,
      pin.intentId,
      owner.principal,
      pin,
      deviceId
    )
    await markLeadTurnDispatchPending(
      connection.db,
      workspace.id,
      pin.intentId,
      owner.principal,
      pin
    )
    await observeLeadTurnRuntime(connection.db, workspace.id, pin.intentId, owner.principal, {
      ...binding,
      state: 'running',
      observedAt: new Date().toISOString(),
    })
    const retain = (
      delegationId?: string,
      overrides: Partial<Parameters<typeof retainLeadPublicationRefusal>[4]> = {},
      reader = owner.principal
    ) => {
      const query = {
        schemaVersion: 'pi-publication-refusal-query/v1',
        kind: delegationId ? 'child' : 'lead',
        workspaceId: pin.workspaceId,
        principalId: 'svc_pi-relay',
        dispatchId: binding.dispatchId,
        preparationRef: pin.preparationRef,
        delegationId: delegationId ?? null,
      }
      const text = `{${Object.keys(query)
        .toSorted()
        .map((key) => `${JSON.stringify(key)}:${JSON.stringify(query[key as keyof typeof query])}`)
        .join(',')}}`
      return retainLeadPublicationRefusal(connection.db, workspace.id, pin.intentId, reader, {
        deviceId,
        ...(delegationId ? { delegationId } : {}),
        refusal: {
          code: delegationId ? 'PI_CHILD_PUBLICATION_REFUSED' : 'PI_LEAD_PUBLICATION_REFUSED',
          reasonCode: 'RESULT_NOT_PUBLISHABLE',
          refusalId: `sha256:${createHash('sha256').update(text).digest('hex')}`,
        },
        evidence: { result: { fixtureAttested: true }, plaintext: 'fixture' },
        ...overrides,
      })
    }
    const read = () =>
      readLeadPublicationRefusals(connection.db, workspace.id, pin.intentId, owner.principal)
    return { owner, second, workspace, topic, pin, binding, retain, read }
  }

  test('lead and child refusal evidence survives replay and a fresh repository connection', async () => {
    const f = await fixture()
    const child = `dlg_${'1'.repeat(26)}`
    await f.retain()
    await f.retain(child)
    await Promise.all([f.retain(), f.retain(child)])
    const fresh = createDatabase(databaseUrl!)
    try {
      const rows = await readLeadPublicationRefusals(
        fresh.db,
        f.workspace.id,
        f.pin.intentId,
        f.owner.principal
      )
      expect(rows.map((row) => row.subject).toSorted()).toEqual([child, 'lead'].toSorted())
      expect(JSON.stringify(rows)).not.toContain('fixtureAttested')
      const stored = await fresh.db
        .select()
        .from(leadPublicationRefusals)
        .where(eq(leadPublicationRefusals.intentId, f.pin.intentId))
      expect(stored).toHaveLength(2)
      expect(stored[0]!.evidence).toEqual({
        result: { fixtureAttested: true },
        plaintext: 'fixture',
      })
    } finally {
      await fresh.close()
    }
  })
  test('wrong machine or query digest cannot poison a turn', async () => {
    const f = await fixture()
    await expect(f.retain(undefined, { deviceId: `rnr_${'2'.repeat(26)}` })).rejects.toThrow(
      'BINDING_MISMATCH'
    )
    await expect(
      f.retain(undefined, {
        refusal: {
          code: 'PI_LEAD_PUBLICATION_REFUSED',
          refusalId: `sha256:${'0'.repeat(64)}`,
          reasonCode: 'RESULT_NOT_PUBLISHABLE',
        },
      })
    ).rejects.toThrow('BINDING_MISMATCH')
    expect(await f.read()).toEqual([])
  })
  test('revoked workspace membership cannot retain or read a final refusal', async () => {
    const f = await fixture()
    await connection.db
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, f.workspace.id),
          eq(workspaceMemberships.userId, f.owner.principal.userId)
        )
      )
    await expect(f.retain()).rejects.toThrow()
    await expect(f.read()).rejects.toThrow()
  })
  test('a current second participant can retain attested evidence; outsiders cannot', async () => {
    const f = await fixture(true)
    const outsider = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    await expect(f.retain(undefined, {}, outsider.principal)).rejects.toThrow()
    await f.retain(undefined, {}, f.second!.principal)
    expect(await f.read()).toHaveLength(1)
    await connection.db
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, f.workspace.id),
          eq(workspaceMemberships.userId, f.second!.principal.userId)
        )
      )
    await expect(f.retain(undefined, {}, f.second!.principal)).rejects.toThrow()
  })
  test('archived direct snapshots retain historical read access with zero or existing refusals, never mutation access', async () => {
    for (const retained of [false, true]) {
      const f = await fixture()
      if (retained) await f.retain()
      await archiveChannel(
        connection.db,
        f.workspace.id,
        f.topic.id,
        f.owner.principal,
        f.topic.version
      )
      expect(
        await readLeadTurnRuntime(connection.db, f.workspace.id, f.pin.intentId, f.owner.principal)
      ).toBeTruthy()
      expect(await f.read()).toHaveLength(retained ? 1 : 0)
      await expect(f.retain()).rejects.toThrow()
    }
  })
  test('lead and child publication serialize against refusal retention under canonical locks', async () => {
    for (const child of [false, true]) {
      const f = await fixture()
      const delegationId = `dlg_${'1'.repeat(26)}`
      await observeLeadTurnRuntime(
        connection.db,
        f.workspace.id,
        f.pin.intentId,
        f.owner.principal,
        { ...f.binding, state: 'completed', observedAt: new Date().toISOString() }
      )
      const publish = () =>
        child
          ? publishLeadChildTerminal(
              connection.db,
              f.workspace.id,
              f.pin.intentId,
              f.owner.principal,
              f.binding,
              {
                delegationId,
                childExecutionId: `exe_${'2'.repeat(26)}`,
                childAttemptId: `att_${'2'.repeat(26)}`,
                role: 'researcher',
                state: 'failed',
                failureCode: 'CHILD_RUNTIME_FAILED',
                publication: 'published',
              },
              async () => {}
            )
          : publishLeadTurnResult(
              connection.db,
              f.workspace.id,
              f.pin.intentId,
              f.owner.principal,
              f.binding,
              sealedAnswer('answer'),
              async () => {}
            )
      await f.retain(child ? delegationId : undefined)
      await expect(publish()).rejects.toThrow('PUBLICATION_WITHHELD')
      const [runtime] = await connection.db
        .select()
        .from(leadTurnRuntime)
        .where(eq(leadTurnRuntime.intentId, f.pin.intentId))
      expect(runtime!.publishedMessageId).toBeNull()
      expect(
        await connection.db
          .select()
          .from(leadChildPublications)
          .where(eq(leadChildPublications.intentId, f.pin.intentId))
      ).toEqual([])
      // Concurrent repeat requests also cannot resurrect successful publication.
      const results = await Promise.allSettled([
        f.retain(child ? delegationId : undefined),
        publish(),
      ])
      expect(results.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    }
  })
})
