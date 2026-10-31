// Authorized portable export and end-to-end residency with sealed message bodies (M18.02.2,
// #1226; TDD A27, A36, A38).
//
// A sealed body (`SealedMessageBody`) is end-to-end ciphertext under the workspace content key:
// the server stores it and holds no key that opens it. The portable format carries a sealed body
// as `{ kind: 'sealed', sealed }`: the ciphertext and its binding travel unchanged, and the restore
// writes them back, so a restored workspace keeps its sealed history as ciphertext. The key never
// travels.
//
// The fixture seals real plaintext with AES-256-GCM under a key that exists only in this test, as
// a device would. The plaintext and the key are canaries: neither may appear in any bundle or in
// the destination. The ciphertext must appear, byte for byte, where the reader is in its audience.
//
// The source is the lane database. The destination is a disposable database created on the lane's
// provisioning instance (MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL), migrated from the repository's
// migrations, and dropped afterwards. Both variables are required: this file fails rather than
// skipping when either is missing, so the residency proof cannot pass without running.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto'

import {
  validatePortableWorkspaceExport,
  type PortableWorkspaceExport,
} from '@adea-ai/types/portable-export'
import type { SealedMessageBody } from '@adea-ai/types'
import { eq, sql } from 'drizzle-orm'
import { migrate } from 'drizzle-orm/postgres-js/migrator'

import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createGroupChannel, createMessage, listMessagesForUser } from '../../src/conversations'
import { createTemporaryUserSession } from '../../src/identity'
import { exportPortableWorkspace, readCompletePortableContent } from '../../src/portable-export'
import { PortableExportError, portableContentDigest } from '../../src/portable-export-content'
import { importPortableWorkspace } from '../../src/portable-import'
import {
  channelParticipants,
  channels,
  messages,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import {
  addWorkspaceMembership,
  createWorkspaceWithOwner,
  removeWorkspaceMembership,
} from '../../src/workspaces'
import { admitGroupMember } from '../fixtures/group-standing'

const sourceUrl = process.env.DATABASE_URL
const provisioningUrl = process.env.MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL
if (!sourceUrl || !provisioningUrl)
  throw new Error(
    'DATABASE_URL and MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL are required: this residency proof restores into a disposable database and must not skip'
  )

const run = randomBytes(6).toString('hex')
const future = () => new Date(Date.now() + 60 * 60 * 1000)

// Each canary names one value that must never leave the source (sealed plaintext, the content
// key, session credentials). Every chat body is sealed; the private body's ciphertext must reach
// exactly its audience.
const contentKey = randomBytes(32)
const canary = {
  contentKey: contentKey.toString('base64url'),
  contentKeyHex: contentKey.toString('hex'),
  ownerCredential: `SEALED-OWNER-CREDENTIAL-${run}`,
  participantCredential: `SEALED-PARTICIPANT-CREDENTIAL-${run}`,
  outsiderCredential: `SEALED-OUTSIDER-CREDENTIAL-${run}`,
  strangerCredential: `SEALED-STRANGER-CREDENTIAL-${run}`,
  sealedPlaintext: `SEALED-PROMPT-PLAINTEXT-CANARY-${run}`,
  sealedPrivatePlaintext: `SEALED-PRIVATE-ANSWER-PLAINTEXT-CANARY-${run}`,
  privateText: `SEALED-PRIVATE-AUDIENCE-CANARY-${run}`,
  publicText: `SEALED-PUBLIC-TEXT-${run}`,
  replyText: `SEALED-REPLY-TEXT-${run}`,
}
/** Never in any bundle, and never in the destination database. */
const secrets = [
  canary.contentKey,
  canary.contentKeyHex,
  canary.sealedPlaintext,
  canary.sealedPrivatePlaintext,
  canary.privateText,
  canary.publicText,
  canary.replyText,
  canary.ownerCredential,
  canary.participantCredential,
  canary.outsiderCredential,
  canary.strangerCredential,
]

/** Seal `plaintext` as a device would: AES-256-GCM, 12-byte nonce, tag appended. */
function seal(
  plaintext: string,
  binding: Pick<SealedMessageBody, 'field' | 'messageId' | 'workspaceId'>
): SealedMessageBody {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', contentKey, nonce)
  cipher.setAAD(Buffer.from(`${binding.workspaceId}|${binding.messageId}|${binding.field}`))
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ])
  return {
    ciphertext: ciphertext.toString('base64url'),
    ckv: 1,
    field: binding.field,
    messageId: binding.messageId,
    nonce: nonce.toString('base64url'),
    workspaceId: binding.workspaceId,
  }
}

/** A chat body as the session sends it, sealed for its message in this workspace. */
function sealedText(text: string, workspaceId: string) {
  const id = randomUUID()
  return { id, bodySealed: seal(text, { field: 'body', messageId: id, workspaceId }) }
}

function scratchNameFor() {
  return `portable_sealed_${randomUUID().replaceAll('-', '').slice(0, 16)}`
}

function assertDisposableScratch(name: string) {
  if (!/^portable_sealed_[0-9a-f]{16}$/.test(name)) throw new Error(`refusing to use ${name}`)
}

function urlForDatabase(url: string, database: string): string {
  const next = new URL(url)
  next.pathname = `/${database}`
  return next.toString()
}

const exportOutcome = (promise: Promise<unknown>) =>
  promise.then(
    () => 'exported',
    (error: unknown) => (error instanceof PortableExportError ? error.code : 'other')
  )

const body = (bundle: PortableWorkspaceExport, messageId: string) =>
  bundle.content.messages.find((message) => message.messageId === messageId)?.body

/** Every row of every app table, as text: a leak anywhere in the database is found here. */
async function dumpAppSchema(connection: DatabaseConnection): Promise<string> {
  const tables = (await connection.db.execute(sql`
    select table_name from information_schema.tables
    where table_schema = 'app' and table_type = 'BASE TABLE' order by table_name
  `)) as unknown as { table_name: string }[]
  const parts: string[] = []
  for (const { table_name } of tables) {
    const rows = (await connection.client.unsafe(
      `select t::text as row from app."${table_name.replaceAll('"', '""')}" t`
    )) as unknown as { row: string }[]
    parts.push(`${table_name}:${rows.map((entry) => entry.row).join('\n')}`)
  }
  return parts.join('\n')
}

describe('portable export and restore with sealed message bodies', () => {
  let source: DatabaseConnection
  let admin: DatabaseConnection | undefined
  let destination: DatabaseConnection | undefined
  let scratch = ''
  let workspaceId = ''
  let laneId = ''
  let privateGroupId = ''
  let sealedPromptId = ''
  let publicSeal: ReturnType<typeof sealedText>
  let replySeal: ReturnType<typeof sealedText>
  let privateSeal: ReturnType<typeof sealedText>
  let sealedPrivateId = ''
  let replyId = ''
  let owner: Awaited<ReturnType<typeof createTemporaryUserSession>>
  let participant: Awaited<ReturnType<typeof createTemporaryUserSession>>
  let outsider: Awaited<ReturnType<typeof createTemporaryUserSession>>
  let stranger: Awaited<ReturnType<typeof createTemporaryUserSession>>
  let ownerBundle: PortableWorkspaceExport
  let participantBundle: PortableWorkspaceExport
  let outsiderBundle: PortableWorkspaceExport
  let sealedPrompt: SealedMessageBody
  let sealedPrivate: SealedMessageBody

  async function removeSource(id: string) {
    const db = source.db
    await db
      .update(messages)
      .set({ replyToMessageId: null, threadRootMessageId: null })
      .where(eq(messages.workspaceId, id))
    await db.delete(messages).where(eq(messages.workspaceId, id))
    await db.delete(channelParticipants).where(eq(channelParticipants.workspaceId, id))
    await db.delete(channels).where(eq(channels.workspaceId, id))
    await db.delete(workspaceMemberships).where(eq(workspaceMemberships.workspaceId, id))
    await db.delete(workspaces).where(eq(workspaces.id, id))
  }

  beforeAll(async () => {
    source = createDatabase(sourceUrl!)
    const person = (credentialDigest: string, displayName: string) =>
      createTemporaryUserSession(source.db, { credentialDigest, displayName, expiresAt: future() })
    owner = await person(canary.ownerCredential, 'Sealed Owner')
    participant = await person(canary.participantCredential, 'Sealed Participant')
    outsider = await person(canary.outsiderCredential, 'Sealed Outsider')
    stranger = await person(canary.strangerCredential, 'Sealed Stranger')
    const { workspace } = await createWorkspaceWithOwner(source.db, {
      idempotencyKey: `sealed-${run}`,
      name: 'Sealed source',
      owner: owner.principal,
    })
    workspaceId = workspace.id
    await addWorkspaceMembership(source.db, workspaceId, participant.principal, 'member')
    await addWorkspaceMembership(source.db, workspaceId, outsider.principal, 'member')

    // A workspace-wide lane: plaintext, a sealed prompt through the product's own write path, and
    // a plaintext reply threaded under the sealed prompt.
    const lane = await createGroupChannel(source.db, workspaceId, owner.principal, {
      idempotencyKey: `sealed-lane-${run}`,
      title: 'Sealed lane',
    })
    laneId = lane.id
    for (const member of [participant, outsider])
      await admitGroupMember(source.db, {
        channelId: laneId,
        member: { userId: member.principal.userId },
        workspaceId,
      })
    publicSeal = sealedText(canary.publicText, workspaceId)
    await createMessage(source.db, workspaceId, laneId, owner.principal, {
      ...publicSeal,
      idempotencyKey: `sealed-public-${run}`,
      sender: { kind: 'user', userId: owner.principal.userId },
    })
    sealedPromptId = randomUUID()
    sealedPrompt = seal(canary.sealedPlaintext, {
      field: 'prompt',
      messageId: sealedPromptId,
      workspaceId,
    })
    await createMessage(source.db, workspaceId, laneId, owner.principal, {
      bodySealed: sealedPrompt,
      id: sealedPromptId,
      idempotencyKey: `sealed-prompt-${run}`,
      sender: { kind: 'user', userId: owner.principal.userId },
    })
    replySeal = sealedText(canary.replyText, workspaceId)
    const [reply] = await source.db
      .insert(messages)
      .values({
        ...replySeal,
        channelId: laneId,
        createPayloadHash: 'a'.repeat(64),
        idempotencyKey: `sealed-reply-${run}`,
        replyToMessageId: sealedPromptId,
        senderKind: 'user',
        senderUserId: participant.principal.userId,
        threadRootMessageId: sealedPromptId,
        workspaceId,
      })
      .returning()
    replyId = reply!.id

    // A participants-only group the outsider is not in: private plaintext and a sealed body.
    const [group] = await source.db
      .insert(channels)
      .values({
        idempotencyKey: `sealed-private-${run}`,
        kind: 'group',
        sortOrder: 1,
        title: 'Sealed private group',
        visibility: 'participants',
        workspaceId,
      })
      .returning()
    privateGroupId = group!.id
    for (const member of [owner, participant])
      await admitGroupMember(source.db, {
        channelId: privateGroupId,
        member: { userId: member.principal.userId },
        workspaceId,
      })
    privateSeal = sealedText(canary.privateText, workspaceId)
    await source.db.insert(messages).values({
      ...privateSeal,
      channelId: privateGroupId,
      createPayloadHash: 'b'.repeat(64),
      idempotencyKey: `sealed-private-text-${run}`,
      senderKind: 'user',
      senderUserId: owner.principal.userId,
      workspaceId,
    })
    sealedPrivateId = randomUUID()
    sealedPrivate = seal(canary.sealedPrivatePlaintext, {
      field: 'body',
      messageId: sealedPrivateId,
      workspaceId,
    })
    await source.db.insert(messages).values({
      bodySealed: sealedPrivate,
      channelId: privateGroupId,
      createPayloadHash: 'c'.repeat(64),
      id: sealedPrivateId,
      idempotencyKey: `sealed-private-body-${run}`,
      senderKind: 'user',
      senderUserId: participant.principal.userId,
      workspaceId,
    })

    const exportAs = (principal: typeof owner.principal) =>
      exportPortableWorkspace(source.db, { principal, workspaceId })
    ownerBundle = await exportAs(owner.principal)
    participantBundle = await exportAs(participant.principal)
    outsiderBundle = await exportAs(outsider.principal)

    scratch = scratchNameFor()
    assertDisposableScratch(scratch)
    admin = createDatabase(urlForDatabase(provisioningUrl!, 'postgres'))
    await admin.client.unsafe(`create database "${scratch}"`)
    destination = createDatabase(urlForDatabase(provisioningUrl!, scratch))
    await migrate(destination.db, { migrationsFolder: `${import.meta.dir}/../../drizzle` })
    // A restore never creates identities: the destination's identity system provisions them.
    await destination.db.insert(users).values(
      ownerBundle.content.users.map((user) => ({
        displayName: user.displayName,
        id: user.userId,
      }))
    )
  }, 300_000)

  afterAll(async () => {
    try {
      await destination?.close()
    } finally {
      if (admin) {
        assertDisposableScratch(scratch)
        await admin.client.unsafe(`drop database if exists "${scratch}" with (force)`)
        await admin.close()
      }
      if (workspaceId && source) await removeSource(workspaceId)
      await source?.close()
    }
  }, 300_000)

  test('the source holds the sealed ciphertext and never the plaintext or the key', async () => {
    const served = await listMessagesForUser(source.db, workspaceId, laneId, owner.principal)
    expect(served.messages.find(({ id }) => id === sealedPromptId)?.bodySealed).toEqual(
      sealedPrompt
    )
    const dump = await dumpAppSchema(source)
    expect(dump).toContain(sealedPrompt.ciphertext)
    expect(dump).toContain(sealedPrivate.ciphertext)
    for (const value of [
      canary.contentKey,
      canary.contentKeyHex,
      canary.sealedPlaintext,
      canary.sealedPrivatePlaintext,
    ])
      expect(dump).not.toContain(value)
  })

  test('every authorized reader of a workspace holding sealed bodies receives a valid version-1 document', () => {
    for (const bundle of [ownerBundle, participantBundle, outsiderBundle]) {
      const verdict = validatePortableWorkspaceExport(bundle)
      expect(verdict.ok).toBe(true)
      expect(portableContentDigest(bundle.content)).toBe(bundle.contentDigest.value)
    }
    const ciphertexts = ownerBundle.content.messages.flatMap((message) =>
      message.body.kind === 'sealed' ? [message.body.sealed.ciphertext] : []
    )
    expect(ciphertexts).toContain(publicSeal.bodySealed.ciphertext)
    expect(ciphertexts).toContain(replySeal.bodySealed.ciphertext)
    expect(ciphertexts).toContain(privateSeal.bodySealed.ciphertext)
    // No message leaves with an empty body standing in for a sealed one.
    expect(ciphertexts.every((ciphertext) => ciphertext.length > 0)).toBe(true)
  })

  test('a sealed body exports as its ciphertext and binding, byte-identical, with its links kept', () => {
    for (const bundle of [ownerBundle, participantBundle, outsiderBundle])
      expect(body(bundle, sealedPromptId)).toEqual({ kind: 'sealed', sealed: sealedPrompt })
    for (const bundle of [ownerBundle, participantBundle])
      expect(body(bundle, sealedPrivateId)).toEqual({ kind: 'sealed', sealed: sealedPrivate })
    // Byte-identical through serialization, not only structurally equal.
    const wire = JSON.parse(JSON.stringify(ownerBundle)) as PortableWorkspaceExport
    const onWire = body(wire, sealedPromptId)
    expect(onWire?.kind === 'sealed' && onWire.sealed.ciphertext).toBe(sealedPrompt.ciphertext)
    expect(onWire?.kind === 'sealed' && onWire.sealed.nonce).toBe(sealedPrompt.nonce)
    const reply = ownerBundle.content.messages.find(({ messageId }) => messageId === replyId)
    expect(reply?.body).toEqual({ kind: 'sealed', sealed: replySeal.bodySealed })
    expect(reply?.replyToMessageId).toBe(sealedPromptId)
    expect(reply?.threadRootMessageId).toBe(sealedPromptId)
  })

  test('no bundle carries the plaintext of a sealed body, the content key or any credential', () => {
    for (const bundle of [ownerBundle, participantBundle, outsiderBundle]) {
      const serialized = JSON.stringify(bundle)
      for (const value of secrets) expect(serialized).not.toContain(value)
    }
  })

  test('the private audience reaches its members only: a member outside it receives neither the group, its text nor its sealed message', () => {
    for (const bundle of [ownerBundle, participantBundle]) {
      expect(JSON.stringify(bundle)).toContain(privateSeal.bodySealed.ciphertext)
      expect(bundle.content.channels.map(({ channelId }) => channelId)).toContain(privateGroupId)
    }
    const outsiderText = JSON.stringify(outsiderBundle)
    expect(outsiderText).toContain(publicSeal.bodySealed.ciphertext)
    expect(outsiderText).not.toContain(privateSeal.bodySealed.ciphertext)
    expect(outsiderText).not.toContain(privateGroupId)
    expect(outsiderText).not.toContain(sealedPrivateId)
    // The private sealed message is outside this reader's audience, so its envelope is too.
    expect(outsiderText).not.toContain(sealedPrivate.ciphertext)
    expect(outsiderBundle.content.channels.map(({ channelId }) => channelId)).toEqual([laneId])
  })

  test('an unauthorized caller is refused and receives nothing; a removed member loses access', async () => {
    expect(
      await exportOutcome(
        exportPortableWorkspace(source.db, { principal: stranger.principal, workspaceId })
      )
    ).toBe('denied')
    expect(await removeWorkspaceMembership(source.db, workspaceId, outsider.principal)).toBe(true)
    try {
      expect(
        await exportOutcome(
          exportPortableWorkspace(source.db, { principal: outsider.principal, workspaceId })
        )
      ).toBe('denied')
    } finally {
      await addWorkspaceMembership(source.db, workspaceId, outsider.principal, 'member')
    }
  })

  test('the owner bundle restores into a clean database whose readback digest matches', async () => {
    const restored = await importPortableWorkspace(destination!.db, {
      bundle: ownerBundle,
      importer: owner.principal,
    })
    expect(restored.workspaceId).toBe(workspaceId)
    expect(restored.contentDigest).toBe(ownerBundle.contentDigest.value)
    expect(restored.counts.messages).toBe(ownerBundle.content.messages.length)
    const reproduced = await destination!.db.transaction((transaction) =>
      readCompletePortableContent(transaction, workspaceId)
    )
    const normalized = {
      ...reproduced!,
      users: reproduced!.users.map((user) => ({
        ...user,
        displayName: ownerBundle.content.users.find(({ userId }) => userId === user.userId)!
          .displayName,
      })),
    }
    expect(portableContentDigest(normalized)).toBe(ownerBundle.contentDigest.value)
  }, 120_000)

  test('the restored sealed bodies are the source ciphertext, unchanged, and still serve to their audience', async () => {
    const rows = await destination!.db
      .select({ bodySealed: messages.bodySealed, id: messages.id })
      .from(messages)
      .where(eq(messages.workspaceId, workspaceId))
    const byId = new Map(rows.map((row) => [row.id, row]))
    expect(byId.get(sealedPromptId)).toEqual({
      bodySealed: sealedPrompt,
      id: sealedPromptId,
    })
    expect(byId.get(sealedPrivateId)).toEqual({
      bodySealed: sealedPrivate,
      id: sealedPrivateId,
    })
    const served = await listMessagesForUser(destination!.db, workspaceId, laneId, owner.principal)
    expect(served.messages.find(({ id }) => id === sealedPromptId)?.bodySealed).toEqual(
      sealedPrompt
    )
  }, 120_000)

  test('residency: the destination holds no plaintext of a sealed body, no content key and no source credential', async () => {
    const dump = await dumpAppSchema(destination!)
    for (const value of secrets) expect(dump).not.toContain(value)
    // The private text reached the destination only because the owner, its member, restored it.
    expect(dump).toContain(privateSeal.bodySealed.ciphertext)
    const memberships = await destination!.db
      .select({ role: workspaceMemberships.role, userId: workspaceMemberships.userId })
      .from(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspaceId))
    expect(memberships).toEqual([{ role: 'owner', userId: owner.principal.userId }])
  }, 120_000)
})
