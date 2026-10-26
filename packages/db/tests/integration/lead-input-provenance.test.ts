import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createTemporaryUserSession } from '../../src/identity'
import { createWorkspaceWithOwner } from '../../src/workspaces'
import { ensureWorkspaceLead } from '../../src/agents'
import { createDirectAgentTopic } from '../../src/conversations'
import { createLeadTurn } from '../../src/lead-turns'
import { agents, messages, workspaceMemberships, workspaces } from '../../src/schema'
import {
  serializeLeadInputComponent,
  withCurrentLeadInputComponent,
  withCurrentLeadInputComponentAccess,
  type LeadInputComponent,
} from '../../src/lead-input-provenance'

const url = process.env.DATABASE_URL
describe.skipIf(!url)('canonical message input provenance', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(url!)
  })
  afterAll(() => connection.close())
  async function fixture() {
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
    const admitted = await createLeadTurn(connection.db, workspace.id, topic.id, actor.principal, {
      bodyText: prompt,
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
    return { actor, workspace, lead, topic, prompt, component, access }
  }
  test('binds exact canonical rows and raw UTF-8 digest, distinct from JSON-string hashing', async () => {
    const f = await fixture()
    expect(f.component.source.contentDigest).toBe(
      `sha256:${createHash('sha256').update(f.prompt, 'utf8').digest('hex')}`
    )
    expect(f.component.source.contentDigest).not.toBe(
      `sha256:${createHash('sha256').update(JSON.stringify(f.prompt)).digest('hex')}`
    )
    expect(f.component.source.revision).toBe(1)
    expect(f.component.completeness).toBe('message_component_only')
    expect(f.component.permission).toBe('none')
    expect(await f.access()).toBe(serializeLeadInputComponent(f.component))
    expect(serializeLeadInputComponent(f.component)).not.toContain(f.prompt)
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
