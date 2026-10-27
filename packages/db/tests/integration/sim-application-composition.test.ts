import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { authorizeWorkspaceAction } from '@adea-ai/auth/authorization'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import {
  createWorkspaceWithOwner,
  ensureBootstrapWorkspaces,
  findWorkspaceMembership,
} from '../../src/workspaces'
import { grantSimAllowlist, revokeSimAllowlist } from '../../src/sim-allowlist'
import { createSimRedemptionStore, createSimSessionLookup } from '../../src/sim-launch-ports'
import {
  authorizationAuditRecords,
  simLaunchCodes,
  simSessions,
  simWorkspaceAllowlist,
  temporaryUserSessions,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import { createSimDatabaseApplicationApi } from '../../../../apps/web/src/server/sim-launch-service'

const url = process.env.DATABASE_URL
const parent = 'https://app.example'
const sim = 'https://sim.example'
const bridgeId = 'bridge_nonce_123456789'

describe.skipIf(!url)('application Sim composition with disposable PostgreSQL', () => {
  let connection: DatabaseConnection
  let owner: { kind: 'user'; userId: string }
  let workspaceId: string
  beforeAll(async () => {
    connection = createDatabase(url!)
    const session = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    owner = session.principal
    await ensureBootstrapWorkspaces(connection.db, owner)
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner,
      idempotencyKey: crypto.randomUUID(),
      name: 'Sim application fixture',
    })
    workspaceId = workspace.id
  })
  afterAll(async () => {
    try {
      const rows = await connection.db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.ownerUserId, owner.userId))
      const ids = rows.map((row) => row.id)
      if (ids.length) {
        await connection.db.delete(simSessions).where(inArray(simSessions.workspaceId, ids))
        await connection.db.delete(simLaunchCodes).where(inArray(simLaunchCodes.workspaceId, ids))
        await connection.db
          .delete(simWorkspaceAllowlist)
          .where(inArray(simWorkspaceAllowlist.workspaceId, ids))
        await connection.db
          .delete(workspaceMemberships)
          .where(inArray(workspaceMemberships.workspaceId, ids))
        await connection.db
          .delete(authorizationAuditRecords)
          .where(inArray(authorizationAuditRecords.workspaceId, ids))
        await connection.db.delete(workspaces).where(inArray(workspaces.id, ids))
      }
      await connection.db
        .delete(temporaryUserSessions)
        .where(eq(temporaryUserSessions.userId, owner.userId))
      await connection.db.delete(users).where(eq(users.id, owner.userId))
    } finally {
      await connection.close()
    }
  })
  test('requires principal, workspace read and exact grant, then issues a durable single-use code', async () => {
    let authenticated = true
    const api = await createSimDatabaseApplicationApi({
      database: connection.db,
      frameOrigin: sim,
      trustedHostOrigins: [parent],
      resolvePrincipal: () => (authenticated ? owner : null),
      authorizeWorkspace: async (principal, permission, id) =>
        (
          await authorizeWorkspaceAction(
            { principal, permission, workspaceId: id },
            {
              findMembership: ({ principal: member, workspaceId: targetId }) =>
                findWorkspaceMembership(connection.db, targetId, member),
            }
          )
        ).allowed,
    })
    const launch = async (id = workspaceId, surface = 'hq') =>
      (
        await api.launch(
          new Request(`${parent}/api/sim/launch`, {
            method: 'POST',
            headers: { origin: parent, 'content-type': 'application/json' },
            body: JSON.stringify({
              schemaVersion: 1,
              workspaceId: id,
              surface,
              platform: 'web',
              bridgeId,
            }),
          })
        )
      ).json() as Promise<{ status: string; code?: string }>
    const count = async () =>
      (
        await connection.db
          .select()
          .from(simLaunchCodes)
          .where(eq(simLaunchCodes.workspaceId, workspaceId))
      ).length
    authenticated = false
    expect((await launch()).status).not.toBe('granted')
    authenticated = true
    expect((await launch()).status).not.toBe('granted')
    expect(await count()).toBe(0)
    await grantSimAllowlist(connection.db, { workspaceId, surface: 'hq' })
    expect((await launch(crypto.randomUUID())).status).not.toBe('granted')
    expect((await launch(workspaceId, 'room-designer')).status).not.toBe('granted')
    expect(await count()).toBe(0)
    const granted = await launch()
    expect(granted.status).toBe('granted')
    const rows = await connection.db
      .select()
      .from(simLaunchCodes)
      .where(eq(simLaunchCodes.workspaceId, workspaceId))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.codeDigest).not.toContain(granted.code!)
    const store = createSimRedemptionStore(connection.db, true)
    const presentation = { bridgeId, origin: sim }
    expect((await store.redeem(granted.code!, presentation, Date.now())).ok).toBe(true)
    expect((await store.redeem(granted.code!, presentation, Date.now())).ok).toBe(false)
    await revokeSimAllowlist(connection.db, { workspaceId, surface: 'hq' })
    expect((await launch()).status).not.toBe('granted')
    expect(await count()).toBe(1)
  })
  test('membership removal invalidates unredeemed codes and active sessions while the workspace grant remains', async () => {
    await grantSimAllowlist(connection.db, { workspaceId, surface: 'hq' })
    const api = await createSimDatabaseApplicationApi({
      database: connection.db,
      frameOrigin: sim,
      trustedHostOrigins: [parent],
      resolvePrincipal: () => owner,
      authorizeWorkspace: async (principal, permission, id) =>
        (
          await authorizeWorkspaceAction(
            { principal, permission, workspaceId: id },
            {
              findMembership: ({ principal: member, workspaceId: targetId }) =>
                findWorkspaceMembership(connection.db, targetId, member),
            }
          )
        ).allowed,
    })
    const launch = async () =>
      (
        await api.launch(
          new Request(`${parent}/api/sim/launch`, {
            method: 'POST',
            headers: { origin: parent, 'content-type': 'application/json' },
            body: JSON.stringify({
              schemaVersion: 1,
              workspaceId,
              surface: 'hq',
              platform: 'web',
              bridgeId,
            }),
          })
        )
      ).json() as Promise<{ status: string; code: string }>
    const first = await launch()
    const second = await launch()
    expect(first.status).toBe('granted')
    expect(second.status).toBe('granted')
    const store = createSimRedemptionStore(connection.db, true)
    const session = { value: crypto.randomUUID(), expiresAt: Date.now() + 60_000 }
    expect(
      (await store.redeemAndSave(first.code, { bridgeId, origin: sim }, Date.now(), session)).ok
    ).toBe(true)
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.userId, owner.userId))
    const redemption = await store.redeemAndSave(
      second.code,
      { bridgeId, origin: sim },
      Date.now(),
      {
        value: crypto.randomUUID(),
        expiresAt: Date.now() + 60_000,
      }
    )
    const activeSession = await createSimSessionLookup(connection.db, Date.now, true)(session.value)
    expect({ redeemed: redemption.ok, sessionActive: activeSession !== null }).toEqual({
      redeemed: false,
      sessionActive: false,
    })
    await connection.db
      .insert(workspaceMemberships)
      .values({ workspaceId, userId: owner.userId, role: 'owner' })
    expect((await store.redeem(second.code, { bridgeId, origin: sim }, Date.now())).ok).toBe(false)
    expect(await createSimSessionLookup(connection.db, Date.now, true)(session.value)).toBeNull()
  })
  test('membership removed after the authorization check cannot issue a code', async () => {
    const api = await createSimDatabaseApplicationApi({
      database: connection.db,
      frameOrigin: sim,
      trustedHostOrigins: [parent],
      resolvePrincipal: () => owner,
      authorizeWorkspace: async () => {
        await connection.db
          .delete(workspaceMemberships)
          .where(eq(workspaceMemberships.userId, owner.userId))
        return true
      },
    })
    const response = await api.launch(
      new Request(`${parent}/api/sim/launch`, {
        method: 'POST',
        headers: { origin: parent, 'content-type': 'application/json' },
        body: JSON.stringify({
          schemaVersion: 1,
          workspaceId,
          surface: 'hq',
          platform: 'web',
          bridgeId,
        }),
      })
    )
    expect((await response.json()).status).not.toBe('granted')
  })
})
