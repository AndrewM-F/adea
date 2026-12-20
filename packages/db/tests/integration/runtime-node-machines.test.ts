// One machine with several ways into it: the host id a node pairs with, the machine the list puts
// it in, and forgetting a path, which revokes it first and keeps its record for audit.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { listWorkspaceEventsAfter } from '../../src/event-log'
import { createTemporaryUserSession } from '../../src/identity'
import {
  createRuntimeNodeChallenge,
  forgetRuntimeNode,
  listRuntimeNodesForUser,
  readRuntimeNode,
  registerRuntimeNode,
  renameRuntimeNode,
  requireEligibleRuntimeNode,
  revokeRuntimeNode,
  RUNTIME_NODE_FORGET_REASON,
  RuntimeNodeError,
} from '../../src/runtime-nodes'
import { runtimeNodes } from '../../src/schema'
import { createWorkspaceWithOwner } from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL
const HOST = 'c'.repeat(64)

function fakeKey(seed: string): string {
  return Buffer.from(seed.padEnd(32, '.')).subarray(0, 32).toString('base64url')
}

function keys(seed: string) {
  return [
    { algorithm: 'ed25519' as const, publicKey: fakeKey(`${seed}-s`), role: 'signing' as const },
    {
      algorithm: 'x25519' as const,
      publicKey: fakeKey(`${seed}-e`),
      role: 'command_encryption' as const,
    },
  ]
}

async function refusalCode(action: () => Promise<unknown>): Promise<string> {
  try {
    await action()
  } catch (error) {
    if (error instanceof RuntimeNodeError) return error.code
    throw error
  }
  throw new Error('Expected the action to be refused')
}

async function refused(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write()
    return false
  } catch {
    return true
  }
}

describe.skipIf(!connectionUrl)('runtime node machines', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  async function fixture(name: string) {
    const owner = await createTemporaryUserSession(connection.db, {
      credentialDigest: `${name}-${crypto.randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace } = await createWorkspaceWithOwner(connection.db, {
      idempotencyKey: `${name}-${crypto.randomUUID()}`,
      name,
      owner: owner.principal,
    })
    const pair = async (
      seed: string,
      input: Partial<{ displayName: string; hostId: string | null }> = {}
    ) => {
      const challenge = await createRuntimeNodeChallenge(connection.db, {
        createdByUserId: owner.principal.userId,
        kind: 'local_device',
        nonce: crypto.randomUUID().replaceAll('-', ''),
        purpose: 'pair',
        workspaceId: workspace.id,
      })
      return registerRuntimeNode(connection.db, {
        challengeId: challenge.challengeId,
        displayName: input.displayName ?? 'omarchy',
        ...(input.hostId !== undefined ? { hostId: input.hostId } : {}),
        keys: keys(seed),
        kind: 'local_device',
        ownerUserId: owner.principal.userId,
        platform: 'linux-x64',
        softwareVersion: '0.168.4',
        workspaceId: workspace.id,
      })
    }
    const hostIdOf = async (id: string) =>
      (
        await connection.db
          .select({ hostId: runtimeNodes.hostId })
          .from(runtimeNodes)
          .where(eq(runtimeNodes.id, id))
      )[0]?.hostId
    return { owner, workspace, pair, hostIdOf }
  }

  test('a node keeps the host id it paired with, and a build without one keeps it', async () => {
    const { pair, hostIdOf } = await fixture('machines-host-id')
    const node = await pair('desktop', { hostId: HOST })
    expect(await hostIdOf(node.id)).toBe(HOST)
    // The read model never carries it.
    expect(JSON.stringify(node)).not.toContain(HOST)
    await pair('desktop')
    expect(await hostIdOf(node.id)).toBe(HOST)
    expect(await refusalCode(() => pair('bad', { hostId: 'not-a-digest' }))).toBe('invalid')
  })

  test('the desktop app, adea serve and an older pairing of one computer list as one machine', async () => {
    const { workspace, pair } = await fixture('machines-group')
    const old = await pair('old', { hostId: null })
    const desktop = await pair('desktop', { hostId: HOST, displayName: 'omarchy' })
    const server = await pair('server', { hostId: HOST, displayName: 'connect-omarchy' })
    const elsewhere = await pair('other', { hostId: 'd'.repeat(64), displayName: 'studio' })
    const listed = await listRuntimeNodesForUser(connection.db, workspace.id)
    const machine = (id: string) => listed.find((node) => node.id === id)?.machine
    expect(machine(desktop.id)).toEqual({ key: `host:${desktop.id}`, matchedBy: 'host' })
    expect(machine(server.id)).toEqual({ key: `host:${desktop.id}`, matchedBy: 'host' })
    expect(machine(old.id)).toEqual({ key: `host:${desktop.id}`, matchedBy: 'name' })
    expect(machine(elsewhere.id)?.key).toBe(`host:${elsewhere.id}`)
  })

  test('forgetting a paired path revokes it first, and its key cannot pair again', async () => {
    const { owner, workspace, pair } = await fixture('machines-forget-paired')
    const node = await pair('stale', { hostId: HOST })
    const { node: forgotten, revoked } = await forgetRuntimeNode(connection.db, {
      actorUserId: owner.principal.userId,
      runtimeNodeId: node.id,
      workspaceId: workspace.id,
    })
    expect(revoked).toBe(true)
    expect(forgotten.pairingState).toBe('revoked')
    expect(forgotten.revocationReason).toBe(RUNTIME_NODE_FORGET_REASON)
    expect(forgotten.forgottenAt).not.toBeNull()
    // The record and its public keys stay for audit.
    expect((await readRuntimeNode(connection.db, workspace.id, node.id)).keys).toHaveLength(2)
    expect(
      await refusalCode(() => requireEligibleRuntimeNode(connection.db, workspace.id, node.id))
    ).toBe('revoked')
    expect(await refusalCode(() => pair('stale', { hostId: HOST }))).toBe('revoked')
    expect(
      await refusalCode(() =>
        forgetRuntimeNode(connection.db, {
          actorUserId: owner.principal.userId,
          runtimeNodeId: node.id,
          workspaceId: workspace.id,
        })
      )
    ).toBe('not_found')
    const events = (await listWorkspaceEventsAfter(connection.db, workspace.id, 0)).filter(
      (event) => event.aggregateId === node.id
    )
    expect(events.map((event) => event.eventType)).toEqual([
      'runtime_node.paired',
      'runtime_node.revoked',
      'runtime_node.forgotten',
    ])
    expect(events.at(-1)?.payload).toMatchObject({ revoked: true })
  })

  test('forgetting a revoked path only forgets it, and frees its name', async () => {
    const { owner, workspace, pair } = await fixture('machines-forget-revoked')
    const gone = await pair('gone', { displayName: 'connect-omarchy' })
    const kept = await pair('kept', { displayName: 'omarchy' })
    await revokeRuntimeNode(connection.db, {
      actorUserId: owner.principal.userId,
      reason: 'old install',
      runtimeNodeId: gone.id,
      workspaceId: workspace.id,
    })
    const { node, revoked } = await forgetRuntimeNode(connection.db, {
      actorUserId: owner.principal.userId,
      runtimeNodeId: gone.id,
      workspaceId: workspace.id,
    })
    expect(revoked).toBe(false)
    expect(node.revocationReason).toBe('old install')
    const listed = await listRuntimeNodesForUser(connection.db, workspace.id)
    expect(listed.find((entry) => entry.id === gone.id)?.machine.matchedBy).toBe('single')
    const renamed = await renameRuntimeNode(connection.db, {
      actorUserId: owner.principal.userId,
      displayName: 'connect-omarchy',
      runtimeNodeId: kept.id,
      workspaceId: workspace.id,
    })
    expect(renamed.displayName).toBe('connect-omarchy')
  })

  test('the database refuses a malformed host id and a forgotten node that is still paired', async () => {
    const { pair } = await fixture('machines-constraints')
    const node = await pair('constraints', { hostId: HOST })
    expect(
      await refused(async () =>
        connection.db
          .update(runtimeNodes)
          .set({ hostId: 'XYZ' })
          .where(eq(runtimeNodes.id, node.id))
      )
    ).toBe(true)
    expect(
      await refused(async () =>
        connection.db
          .update(runtimeNodes)
          .set({ forgottenAt: new Date() })
          .where(eq(runtimeNodes.id, node.id))
      )
    ).toBe(true)
  })
})
