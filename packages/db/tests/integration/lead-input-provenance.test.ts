import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDirectAgentTopic } from '../../src/conversations'
import { createLeadTurn } from '../../src/lead-turns'
import type { RequestedRoleModelSelections } from '../../src/lead-model-selections'
import { agents, messages, workspaceMemberships, workspaces } from '../../src/schema'
import {
  serializeLeadInputComponent,
  withCurrentLeadInputComponent,
  withCurrentLeadInputEvidence,
  withCurrentLeadInputComponentAccess,
  type LeadInputComponent,
} from '../../src/lead-input-provenance'
import { sealedPrompt } from '../fixtures/sealed-body'

const url = process.env.DATABASE_URL
describe.skipIf(!url)('canonical message input provenance', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(url!)
  })
  afterAll(() => connection.close())
  async function fixture(requestedModelSelections?: RequestedRoleModelSelections) {
    const actor = await createTemporaryUserSession(connection.db, {
      credentialDigest: crypto.randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    const { workspace: createdWorkspace } = await createWorkspaceWithOwner(connection.db, {
      name: 'Synthetic provenance',
      owner: actor.principal,
      idempotencyKey: crypto.randomUUID(),
    })
    const [workspace] = await connection.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, createdWorkspace.id))
    if (!workspace) throw new Error('Canonical fixture workspace missing')
    const lead = await ensureWorkspaceLead(connection.db, workspace.id, actor.principal)
    const topic = await createDirectAgentTopic(
      connection.db,
      workspace.id,
      lead.id,
      actor.principal,
      { title: 'Source', idempotencyKey: crypto.randomUUID() }
    )
    const prompt = 'Exact UTF-8 🐙\n"quoted" input'
    const sealed = sealedPrompt(prompt)
    const admitted = await createLeadTurn(connection.db, workspace.id, topic.id, actor.principal, {
      ...sealed,
      ...(requestedModelSelections ? { requestedModelSelections } : {}),
      idempotencyKey: crypto.randomUUID(),
    })
    const component = (await withCurrentLeadInputComponent(
      connection.db,
      workspace.controlPlaneWorkspaceId!,
      admitted.leadTurn.intentId,
      async (value) => value
    ))!
    expect(component).toBeDefined()
    const access = (expected: LeadInputComponent = component, userId = actor.principal.userId) =>
      withCurrentLeadInputComponentAccess(connection.db, expected, userId, async (value) =>
        serializeLeadInputComponent(value)
      )
    return { actor, workspace, lead, topic, prompt, seal: sealed.bodySealed, component, access }
  }
  test('binds exact canonical rows and the digest of the canonical seal, never the prompt', async () => {
    const f = await fixture()
    // Adea cannot read a sealed prompt, so the component attests the seal in canonical key order.
    const canonicalSeal = JSON.stringify(
      Object.fromEntries(
        Object.entries(f.seal).toSorted(([left], [right]) => left.localeCompare(right))
      )
    )
    expect(f.component.source.contentDigest).toBe(
      `sha256:${createHash('sha256').update(canonicalSeal, 'utf8').digest('hex')}`
    )
    expect(f.component.source.contentDigest).not.toBe(
      `sha256:${createHash('sha256').update(f.prompt, 'utf8').digest('hex')}`
    )
    expect(f.component.source.revision).toBe(1)
    expect(f.component.completeness).toBe('message_component_only')
    expect(f.component.permission).toBe('none')
    expect(await f.access()).toBe(serializeLeadInputComponent(f.component))
    expect(serializeLeadInputComponent(f.component)).not.toContain(f.prompt)
  })
  test('pairs the complete canonical product and derived component in one held read', async () => {
    const selections = {
      lead: { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 2 },
      child: { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 3 },
    }
    const f = await fixture(selections)
    const evidence = await withCurrentLeadInputEvidence(
      connection.db,
      f.workspace.controlPlaneWorkspaceId!,
      f.component.intentId,
      async (pair) => pair
    )
    expect(evidence).toBeDefined()
    expect(evidence!.product.sealedPrompt).toEqual(f.seal)
    expect(evidence!.product.actorUserId).toBe(f.actor.principal.userId)
    expect(evidence!.product.audience).toContain(`user:${f.actor.principal.userId}`)
    expect(evidence!.product.requestedModelSelections).toEqual(selections)
    expect(evidence!.component).toEqual(f.component)
    expect(evidence!.component.profile.profileId).toBe(evidence!.product.profileId)
    expect(evidence!.component.source.ref).toBe(`message:${evidence!.product.messageId}`)
    expect(Object.isFrozen(evidence)).toBe(true)
    expect(Object.isFrozen(evidence!.product)).toBe(true)
  })

  test('holds the canonical message lock through the paired callback', async () => {
    const f = await fixture()
    const writer = createDatabase(url!, { maxConnections: 1 })
    let enter!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const reading = withCurrentLeadInputEvidence(
      connection.db,
      f.workspace.controlPlaneWorkspaceId!,
      f.component.intentId,
      async (pair) => {
        enter()
        await held
        return pair
      }
    )
    let changing: Promise<unknown> | undefined
    try {
      await Promise.race([
        entered,
        reading.then(() => {
          throw new Error('Reader finished without held callback')
        }),
      ])
      const [{ pid }] = await writer.client<{ pid: number }[]>`select pg_backend_pid() as pid`
      changing =
        writer.client`update app.messages set body_sealed = jsonb_set(body_sealed, '{ciphertext}', '"Q2hhbmdlZA"'), version = 2, edited_at = now() where id = ${f.component.audienceReference.messageId}`.then(
          (rows) => rows
        )
      let blocked = false
      const deadline = Date.now() + 1500
      while (Date.now() < deadline) {
        const [{ count }] = await connection.client<
          { count: number }[]
        >`select cardinality(pg_blocking_pids(${pid})) as count`
        if (count > 0) {
          blocked = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(blocked).toBe(true)
      release()
      const pair = await reading
      expect(pair!.product.sealedPrompt).toEqual(f.seal)
      expect(pair!.component).toEqual(f.component)
      await changing
      await expect(
        withCurrentLeadInputEvidence(
          connection.db,
          f.workspace.controlPlaneWorkspaceId!,
          f.component.intentId,
          async (retained) => retained
        )
      ).rejects.toThrow('Lead turn unavailable')
    } finally {
      release()
      await reading
      await changing
      await writer.close()
    }
  })

  test('rejects forged digest, source identity, audience and profile pins without disclosure', async () => {
    const f = await fixture()
    for (const component of [
      {
        ...f.component,
        source: { ...f.component.source, contentDigest: `sha256:${'0'.repeat(64)}` },
      },
      { ...f.component, source: { ...f.component.source, ref: `message:${crypto.randomUUID()}` } },
      {
        ...f.component,
        scope: { ...f.component.scope, audienceDigest: `sha256:${'0'.repeat(64)}` },
      },
      {
        ...f.component,
        profile: {
          ...f.component.profile,
          profileRevision: f.component.profile.profileRevision + 1,
        },
      },
    ])
      expect(await f.access(component)).toBeUndefined()
    expect(await f.access(f.component, crypto.randomUUID())).toBeUndefined()
  })
  test('revoked membership, edited message and changed current profile deny retained component', async () => {
    const removed = await fixture()
    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, removed.workspace.id))
    expect(await removed.access()).toBeUndefined()
    const edited = await fixture()
    await connection.db
      .update(messages)
      .set({ version: 2, editedAt: new Date() })
      .where(eq(messages.id, edited.component.audienceReference.messageId))
    expect(await edited.access()).toBeUndefined()
    const profile = await fixture()
    await connection.db
      .update(agents)
      .set({ profileRevision: profile.component.profile.profileRevision + 1 })
      .where(eq(agents.id, profile.lead.id))
    expect(await profile.access()).toBeUndefined()
  })
})
