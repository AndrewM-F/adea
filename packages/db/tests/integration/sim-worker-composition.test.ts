import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq, inArray, sql } from 'drizzle-orm'
import type { UserPrincipalRef } from '@adea-ai/types'

import { createDatabase, type AgentHqDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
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
import { grantSimAllowlist, revokeSimAllowlist } from '../../src/sim-allowlist'
import { createSimIssuerStores, createSimMembershipIssuerStores } from '../../src/sim-launch-ports'
import { createSimRedemptionStore } from '../../src/sim-launch-ports'
import { revokeSimSession, withSimSessionAsset } from '../../src/sim-launch-sessions'
import {
  archiveWorkspace,
  createWorkspaceWithOwner,
  ensureBootstrapWorkspaces,
} from '../../src/workspaces'
import { createSimHostWorker } from '../../../../apps/web/src/server/sim-host-worker'
import {
  createSimWorkerComposition,
  type SimWorkerEnvironment,
} from '../../../../apps/web/src/server/sim-worker-composition'
import { openSimPostgresStores } from '../../../../apps/web/src/server/sim-worker-postgres'

// The Worker composition over the real durable stores. The database is the disposable test
// database; the bucket is a fake that records every key it is asked for. No Cloudflare binding,
// credential or network is involved.
const connectionUrl = process.env.DATABASE_URL

const SIM_ORIGIN = 'https://sim.example'
const PARENT_ORIGIN = 'https://app.example'
const BRIDGE = 'bridge_nonce_123456789'

/** The composed Worker, its environment, and the keys its fake bucket was asked for. */
function composed(onGet?: () => Promise<void>, createBody?: () => ReadableStream) {
  const asked: string[] = []
  const environment: SimWorkerEnvironment = {
    SIM_DATABASE: { connectionString: connectionUrl! },
    SIM_EXPORT_PREFIX: 'qualification',
    SIM_EXPORT: {
      async get(key) {
        asked.push(key)
        if (onGet) await onGet()
        return key === 'qualification/engine.js'
          ? { body: createBody ? createBody() : new Response('engine').body, httpMetadata: {} }
          : null
      },
    },
    SIM_ORIGIN,
    SIM_PARENT_ORIGINS: PARENT_ORIGIN,
  }
  const worker = createSimHostWorker<SimWorkerEnvironment>(
    createSimWorkerComposition({
      contract: {
        assetPrefix: '/assets/agent-sim/',
        entryFiles: {
          hq: 'engine.js',
          'room-designer': 'room-designer.js',
          'character-designer': 'character-designer.js',
        },
      },
      frameScript: '// public bootstrap only',
      openStores: openSimPostgresStores,
    })
  )
  return { worker, environment, asked }
}

const asset = (cookie: string) =>
  new Request(`${SIM_ORIGIN}/assets/agent-sim/engine.js`, { headers: { cookie } })

describe.skipIf(!connectionUrl)('the hosted Sim Worker composition on PostgreSQL', () => {
  let connection: DatabaseConnection
  const owners: UserPrincipalRef[] = []

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })

  afterAll(async () => {
    for (const owner of owners) {
      const rows = await connection.db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(eq(workspaces.ownerUserId, owner.userId))
      const ids = rows.map((row) => row.id)
      if (ids.length > 0) {
        await connection.db.delete(simSessions).where(inArray(simSessions.workspaceId, ids))
        await connection.db.delete(simLaunchCodes).where(inArray(simLaunchCodes.workspaceId, ids))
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
    }
    await connection.close()
  })

  async function fixture() {
    const session = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    owners.push(session.principal)
    await ensureBootstrapWorkspaces(connection.db, session.principal)
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      owner: session.principal,
      idempotencyKey: `sim-worker-${crypto.randomUUID()}`,
      name: 'Sim Worker composition fixture',
    })
    return { owner: session.principal, workspace }
  }

  async function launch(
    worker: ReturnType<typeof composed>['worker'],
    env: SimWorkerEnvironment,
    workspaceId: string,
    userId?: string
  ) {
    const code = `code-${crypto.randomUUID()}`
    const stores = userId
      ? createSimMembershipIssuerStores(connection.db, userId)
      : createSimIssuerStores(connection.db)
    await stores(workspaceId).issue(
      code,
      { surface: 'hq', bridgeId: BRIDGE, origin: SIM_ORIGIN },
      Date.now() + 60_000
    )
    const response = await worker.fetch(
      new Request(`${SIM_ORIGIN}/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: SIM_ORIGIN },
        body: JSON.stringify({ schemaVersion: 1, code, bridgeId: BRIDGE }),
      }),
      env
    )
    return response.headers.get('set-cookie')?.split(';')[0]
  }

  test('a granted workspace redeems a code and reads the engine through the composed Worker', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    expect(cookie).toBeTruthy()
    const response = await worker.fetch(asset(cookie!), environment)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('engine')
    expect(asked).toEqual(['qualification/engine.js'])
  })

  test('withdrawing the grant or archiving the workspace stops an open session, with no further bucket read', async () => {
    const withdrawn = await fixture()
    const archived = await fixture()
    const { worker, environment, asked } = composed()
    const sessions: { cookie: string }[] = []
    for (const { workspace, owner } of [withdrawn, archived]) {
      await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
      const cookie = await launch(worker, environment, workspace.id, owner.userId)
      expect(cookie).toBeTruthy()
      expect((await worker.fetch(asset(cookie!), environment)).status).toBe(200)
      sessions.push({ cookie: cookie! })
    }
    expect(asked).toHaveLength(2)

    await revokeSimAllowlist(connection.db, { workspaceId: withdrawn.workspace.id, surface: 'hq' })
    await archiveWorkspace(connection.db, archived.workspace.id, archived.owner)
    for (const { cookie } of sessions) {
      expect((await worker.fetch(asset(cookie), environment)).status).toBeGreaterThanOrEqual(400)
    }
    expect(asked).toHaveLength(2)
  })

  test('an old unbound code cannot create a session or read an asset', async () => {
    const { workspace } = await fixture()
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id)
    expect(cookie).toBeUndefined()
    expect(asked).toEqual([])
  })

  test('role change invalidates an active session even when the new role can read', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    expect((await worker.fetch(asset(cookie!), environment)).status).toBe(200)
    await connection.db
      .update(workspaceMemberships)
      .set({ role: 'admin' })
      .where(eq(workspaceMemberships.userId, owner.userId))
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    expect(asked).toHaveLength(1)
  })

  test('changing the membership identity invalidates its active session', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    expect((await worker.fetch(asset(cookie!), environment)).status).toBe(200)
    await connection.db
      .update(workspaceMemberships)
      .set({ id: crypto.randomUUID() })
      .where(eq(workspaceMemberships.workspaceId, workspace.id))
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    expect(asked).toHaveLength(1)
  })

  test('disabling and re-enabling a user cannot revive a session', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    expect((await worker.fetch(asset(cookie!), environment)).status).toBe(200)
    await connection.db
      .update(users)
      .set({ disabledAt: new Date() })
      .where(eq(users.id, owner.userId))
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    await connection.db.update(users).set({ disabledAt: null }).where(eq(users.id, owner.userId))
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    expect(asked).toHaveLength(1)
  })

  test('direct grant removal invalidates the session before a later private read', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    expect((await worker.fetch(asset(cookie!), environment)).status).toBe(200)
    await connection.db
      .delete(simWorkspaceAllowlist)
      .where(eq(simWorkspaceAllowlist.workspaceId, workspace.id))
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    expect(asked).toHaveLength(1)
  })

  test('membership removal waits for an admitted asset read and denies the next read', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const { worker, environment, asked } = composed(async () => {
      entered()
      await barrier
    })
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    const reading = worker.fetch(asset(cookie!), environment)
    await started
    const deleting = connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.userId, owner.userId))
    const removal = Promise.resolve(deleting)
    try {
      let waiting = false
      for (let i = 0; i < 500; i++) {
        const rows = await connection.db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`
        )
        if (rows[0]?.waiting) {
          waiting = true
          break
        }
        await Bun.sleep(10)
      }
      expect(waiting).toBe(true)
    } finally {
      release()
    }
    expect((await reading).status).toBe(200)
    await removal
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    expect(asked).toHaveLength(1)
  })

  test('direct session revocation waits for an admitted asset read and denies the next read', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const { worker, environment, asked } = composed(async () => {
      entered()
      await barrier
    })
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    const reading = worker.fetch(asset(cookie!), environment)
    await started
    const revoking = revokeSimSession(connection.db, cookie!.split('=')[1]!, Date.now())
    try {
      let waiting = false
      for (let i = 0; i < 500; i++) {
        const rows = await connection.db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`
        )
        if (rows[0]?.waiting) {
          waiting = true
          break
        }
        await Bun.sleep(10)
      }
      expect(waiting).toBe(true)
    } finally {
      release()
    }
    expect((await reading).status).toBe(200)
    expect(await revoking).toBe(true)
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
    expect(asked).toHaveLength(1)
  })

  test('membership removal cannot commit while an admitted R2 body is still being read', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const { worker, environment } = composed(
      undefined,
      () =>
        new ReadableStream({
          async pull(controller) {
            entered()
            await barrier
            controller.enqueue(new TextEncoder().encode('engine'))
            controller.close()
          },
        })
    )
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    const reading = worker.fetch(asset(cookie!), environment)
    await started
    const removal = Promise.resolve(
      connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, owner.userId))
    )
    try {
      let waiting = false
      for (let i = 0; i < 200; i++) {
        const rows = await connection.db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`
        )
        if (rows[0]?.waiting) {
          waiting = true
          break
        }
        await Bun.sleep(10)
      }
      expect(waiting).toBe(true)
    } finally {
      release()
    }
    expect(await (await reading).text()).toBe('engine')
    await removal
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
  })

  test('a stalled bucket lookup times out and releases membership revocation', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const { worker, environment } = composed(async () => {
      entered()
      await barrier
    })
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    const reading = worker.fetch(asset(cookie!), environment)
    await started
    const removal = Promise.resolve(
      connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, owner.userId))
    )
    try {
      expect((await reading).status).toBeGreaterThanOrEqual(400)
      await removal
    } finally {
      release()
    }
    expect((await worker.fetch(asset(cookie!), environment)).status).toBeGreaterThanOrEqual(400)
  }, 25_000)

  test('expired membership-bound sessions never start a private read', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const code = `code-${crypto.randomUUID()}`
    await createSimMembershipIssuerStores(
      connection.db,
      owner.userId
    )(workspace.id).issue(
      code,
      { surface: 'hq', bridgeId: BRIDGE, origin: SIM_ORIGIN },
      Date.now() + 60_000
    )
    const value = crypto.randomUUID()
    expect(
      (
        await createSimRedemptionStore(connection.db, true).redeemAndSave(
          code,
          { bridgeId: BRIDGE, origin: SIM_ORIGIN },
          Date.now(),
          { value, expiresAt: Date.now() - 1 }
        )
      ).ok
    ).toBe(true)
    let reads = 0
    expect(
      await withSimSessionAsset(connection.db, value, workspace.id, 'hq', async () => {
        reads++
        return 'private'
      })
    ).toBeNull()
    expect(reads).toBe(0)
  })

  test('membership removal waits for in-flight issuance and consumes its code', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const wrapped = new Proxy(connection.db, {
      get(target, property) {
        if (property === 'transaction')
          return (callback: (tx: unknown) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              const result = await callback(tx)
              entered()
              await barrier
              return result
            })
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as AgentHqDatabase
    const code = `code-${crypto.randomUUID()}`
    const issuing = createSimMembershipIssuerStores(
      wrapped,
      owner.userId
    )(workspace.id).issue(
      code,
      { surface: 'hq', bridgeId: BRIDGE, origin: SIM_ORIGIN },
      Date.now() + 60_000
    )
    await started
    const removal = Promise.resolve(
      connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, owner.userId))
    )
    try {
      let waiting = false
      for (let i = 0; i < 500; i++) {
        const rows = await connection.db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`
        )
        if (rows[0]?.waiting) {
          waiting = true
          break
        }
        await Bun.sleep(10)
      }
      expect(waiting).toBe(true)
    } finally {
      release()
    }
    await issuing
    await removal
    expect(
      (
        await createSimRedemptionStore(connection.db, true).redeem(
          code,
          { bridgeId: BRIDGE, origin: SIM_ORIGIN },
          Date.now()
        )
      ).ok
    ).toBe(false)
  })

  test('membership removal waits for in-flight redemption and revokes the resulting session', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const code = `code-${crypto.randomUUID()}`
    await createSimMembershipIssuerStores(
      connection.db,
      owner.userId
    )(workspace.id).issue(
      code,
      { surface: 'hq', bridgeId: BRIDGE, origin: SIM_ORIGIN },
      Date.now() + 60_000
    )
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const barrier = new Promise<void>((resolve) => {
      release = resolve
    })
    const wrapped = new Proxy(connection.db, {
      get(target, property) {
        if (property === 'transaction')
          return (callback: (tx: unknown) => Promise<unknown>) =>
            target.transaction(async (tx) => {
              const result = await callback(tx)
              entered()
              await barrier
              return result
            })
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    }) as AgentHqDatabase
    const value = crypto.randomUUID()
    const redeeming = createSimRedemptionStore(wrapped, true).redeemAndSave(
      code,
      { bridgeId: BRIDGE, origin: SIM_ORIGIN },
      Date.now(),
      { value, expiresAt: Date.now() + 60_000 }
    )
    await started
    const removal = Promise.resolve(
      connection.db
        .delete(workspaceMemberships)
        .where(eq(workspaceMemberships.userId, owner.userId))
    )
    try {
      let waiting = false
      for (let i = 0; i < 500; i++) {
        const rows = await connection.db.execute<{ waiting: number }>(
          sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`
        )
        if (rows[0]?.waiting) {
          waiting = true
          break
        }
        await Bun.sleep(10)
      }
      expect(waiting).toBe(true)
    } finally {
      release()
    }
    expect((await redeeming).ok).toBe(true)
    await removal
    expect(
      await withSimSessionAsset(connection.db, value, workspace.id, 'hq', async () => 'private')
    ).toBeNull()
  })

  test('an unreachable database answers closed, never an asset', async () => {
    const { workspace, owner } = await fixture()
    await grantSimAllowlist(connection.db, { workspaceId: workspace.id, surface: 'hq' })
    const { worker, environment, asked } = composed()
    const cookie = await launch(worker, environment, workspace.id, owner.userId)
    const down: SimWorkerEnvironment = {
      ...environment,
      SIM_DATABASE: {
        connectionString: 'postgresql://sim_host:x@127.0.0.1:1/none?connect_timeout=2',
      },
    }
    const response = await worker.fetch(asset(cookie!), down)
    expect(response.status).toBeGreaterThanOrEqual(500)
    expect(asked).toEqual([])
  })
})
