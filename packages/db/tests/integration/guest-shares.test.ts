// Guest links of one conversation (#409): the relay's store, against a real PostgreSQL. Covers the
// security review's findings: the atomic first-open binding, the refused-open counter and its
// auto-revoke, expiry and the sweep, the owner losing the conversation, owner and workspace scoping,
// archived and deletion-pending workspaces, and the create limits and their lock.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'

import type { UserPrincipalRef } from '@adea-ai/types'
import { and, eq } from 'drizzle-orm'

import { deleteAccountForAuthIdentity } from '../../src/account-deletion'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import {
  createGuestShare,
  decideGuestFeedback,
  GUEST_FEEDBACK_PENDING_MAX,
  GUEST_SHARE_REFUSED_OPENS_MAX,
  GUEST_SHARE_RETENTION_MS,
  GUEST_SHARE_SWEEP_BATCH,
  GUEST_SHARES_CREATED_PER_OWNER_PER_DAY,
  GUEST_SHARES_CREATED_PER_WORKSPACE_PER_DAY,
  GUEST_SHARES_LIVE_PER_OWNER,
  GUEST_SHARES_LIVE_PER_WORKSPACE,
  GUEST_SHARES_PER_CHANNEL,
  GuestSharesDisabledError,
  listGuestFeedback,
  listGuestShares,
  openGuestShare,
  readGuestSharePolicy,
  revokeGuestShare,
  setGuestSharePolicy,
  submitGuestFeedback,
  sweepGuestShares,
} from '../../src/guest-shares'
import { GUEST_SHARE_EVENT_RETENTION_MS } from '../../src/guest-share-events'
import { createTemporaryUserSession, createUserWithAuthIdentity } from '../../src/identity'
import { createProject } from '../../src/projects'
import {
  channels,
  conversationGuestFeedback,
  conversationGuestShareEvents,
  conversationGuestShares,
  workspaceGuestSharePolicies,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import {
  addWorkspaceMembership,
  archiveWorkspace,
  createWorkspaceWithOwner,
  removeWorkspaceMembership,
} from '../../src/workspaces'

const connectionUrl = process.env.DATABASE_URL
const HOUR = 60 * 60 * 1000

const digest = () => randomBytes(32).toString('hex')
// Shape-valid base64url ciphertext; the store never reads it.
const sealedText = () => randomBytes(48).toString('base64url')

describe.skipIf(!connectionUrl)('guest shares (#409)', () => {
  let connection: DatabaseConnection
  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => connection.close())

  const identities = new Map<string, { provider: 'better-auth'; subject: string }>()
  const person = async (label: string): Promise<UserPrincipalRef> => {
    const identity = {
      provider: 'better-auth' as const,
      subject: `guest-${label}-${crypto.randomUUID()}`,
    }
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity,
      profile: { displayName: label },
    })
    identities.set(principal.userId, identity)
    return principal
  }

  /**
   * Holds a write's row locks open while a create runs, so the create must wait for it: the
   * create is refused once the write commits.
   */
  const racing = async (
    write: (tx: Parameters<Parameters<typeof connection.db.transaction>[0]>[0]) => Promise<unknown>,
    create: () => Promise<unknown>
  ) => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let locked!: () => void
    const ready = new Promise<void>((resolve) => {
      locked = resolve
    })
    const writing = connection.db.transaction(async (tx) => {
      await write(tx)
      locked()
      await held
    })
    await ready
    let settled = false
    const creating = create().finally(() => {
      settled = true
    })
    creating.catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const waited = !settled
    release()
    await writing
    return { waited, creating }
  }

  const workspaceFor = async (owner: UserPrincipalRef) =>
    (
      await createWorkspaceWithOwner(connection.db, {
        idempotencyKey: `guest-shares-${crypto.randomUUID()}`,
        name: `Guests ${crypto.randomUUID().slice(0, 8)}`,
        owner,
      })
    ).workspace

  const channelIn = async (workspaceId: string, owner: UserPrincipalRef) => {
    const project = await createProject(connection.db, workspaceId, owner, {
      iconKey: 'folder',
      name: `Project ${crypto.randomUUID().slice(0, 8)}`,
    })
    const [channel] = await connection.db
      .select({ id: channels.id })
      .from(channels)
      .where(eq(channels.projectId, project.id))
    return channel!.id
  }

  const setup = async () => {
    const owner = await person('owner')
    const workspace = await workspaceFor(owner)
    const channelId = await channelIn(workspace.id, owner)
    return { owner, workspaceId: workspace.id, channelId }
  }

  const make = (
    owner: UserPrincipalRef,
    workspaceId: string,
    channelId: string,
    options: Readonly<{ allowFeedback?: boolean; lifetimeMs?: number; now?: Date }> = {}
  ) => {
    const tokenDigest = digest()
    const now = options.now ?? new Date()
    return createGuestShare(
      connection.db,
      owner,
      {
        workspaceId,
        channelId,
        tokenDigest,
        sealed: sealedText(),
        expiresAt: new Date(now.getTime() + (options.lifetimeMs ?? HOUR)),
        allowFeedback: options.allowFeedback ?? true,
      },
      now
    ).then((share) => ({ share, tokenDigest }))
  }

  const row = async (id: string) =>
    (
      await connection.db
        .select()
        .from(conversationGuestShares)
        .where(eq(conversationGuestShares.id, id))
    )[0]

  test('the first open binds the share atomically; every other browser gets the same refusal', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    const browsers = Array.from({ length: 4 }, digest)
    const opened = await Promise.all(
      browsers.map((bindingDigest) =>
        openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest })
      )
    )
    const winners = browsers.filter((_, index) => opened[index]!.status === 'open')
    expect(winners).toHaveLength(1)
    const stored = await row(share.id)
    expect(stored!.guestBindingDigest).toBe(winners[0]!)
    expect(stored!.openCount).toBe(1)
    expect(stored!.refusedOpens).toBe(3)
    // The bound browser opens again; a forged token never does.
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: winners[0]!,
        })
      ).status
    ).toBe('open')
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest: digest(),
          bindingDigest: winners[0]!,
        })
      ).status
    ).toBe('missing')
    expect((await row(share.id))!.firstOpenedAt).toEqual(stored!.firstOpenedAt)
  })

  test('refused opens past the bound revoke the share and drop its ciphertext', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    const bound = digest()
    await openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest: bound })
    for (let attempt = 0; attempt < GUEST_SHARE_REFUSED_OPENS_MAX; attempt += 1)
      expect(
        (
          await openGuestShare(connection.db, {
            shareId: share.id,
            tokenDigest,
            bindingDigest: digest(),
          })
        ).status
      ).toBe('missing')
    const stored = await row(share.id)
    expect(stored!.refusedOpens).toBe(GUEST_SHARE_REFUSED_OPENS_MAX)
    expect(stored!.revokedAt).not.toBeNull()
    expect(stored!.sealed).toBeNull()
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: bound,
        })
      ).status
    ).toBe('missing')
  })

  test('a recheck neither binds nor counts as an open', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    const browser = digest()
    // A recheck before any open (a scanner, a stale tab) binds nothing.
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: browser,
          recheck: true,
        })
      ).status
    ).toBe('missing')
    expect((await row(share.id))!.guestBindingDigest).toBeNull()
    await openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest: browser })
    const first = await row(share.id)
    for (let check = 0; check < 3; check += 1)
      expect(
        (
          await openGuestShare(connection.db, {
            shareId: share.id,
            tokenDigest,
            bindingDigest: browser,
            recheck: true,
          })
        ).status
      ).toBe('open')
    const after = await row(share.id)
    expect(after!.openCount).toBe(1)
    expect(after!.lastOpenedAt).toEqual(first!.lastOpenedAt)
    // Another browser's recheck still counts against the share.
    await openGuestShare(connection.db, {
      shareId: share.id,
      tokenDigest,
      bindingDigest: digest(),
      recheck: true,
    })
    expect((await row(share.id))!.refusedOpens).toBe(1)
  })

  test('expiry drops the ciphertext; the sweep drops ended suggestions and old rows', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const now = new Date()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId, { now })
    const other = await make(owner, workspaceId, channelId, { now })
    const browser = digest()
    await openGuestShare(
      connection.db,
      { shareId: share.id, tokenDigest, bindingDigest: browser },
      now
    )
    expect(
      await submitGuestFeedback(
        connection.db,
        { shareId: share.id, tokenDigest, bindingDigest: browser, sealed: sealedText() },
        now
      )
    ).toBe('queued')
    const later = new Date(now.getTime() + 2 * HOUR)
    expect(
      (
        await openGuestShare(
          connection.db,
          { shareId: share.id, tokenDigest, bindingDigest: browser },
          later
        )
      ).status
    ).toBe('missing')
    expect((await row(share.id))!.sealed).toBeNull()
    expect(
      await submitGuestFeedback(
        connection.db,
        { shareId: share.id, tokenDigest, bindingDigest: browser, sealed: sealedText() },
        later
      )
    ).toBe('missing')
    // The other expired share was never opened again; the owner's list sweeps it.
    expect((await row(other.share.id))!.sealed).not.toBeNull()
    await listGuestShares(connection.db, owner, workspaceId, channelId, later)
    expect((await row(other.share.id))!.sealed).toBeNull()
    const waiting = await connection.db
      .select()
      .from(conversationGuestFeedback)
      .where(eq(conversationGuestFeedback.shareId, share.id))
    expect(waiting).toHaveLength(0)
    // Past retention the rows go too.
    const pastRetention = new Date(later.getTime() + GUEST_SHARE_RETENTION_MS)
    await sweepGuestShares(connection.db, pastRetention)
    expect(await row(share.id)).toBeUndefined()
    expect(await row(other.share.id)).toBeUndefined()
    // The scheduled sweep repeats: a second run finds nothing left to change.
    expect(await sweepGuestShares(connection.db, pastRetention)).toEqual({
      expired: 0,
      feedback: 0,
      deleted: 0,
      events: 0,
    })
  })

  test('an owner who can no longer read the conversation stops showing it and hearing from it', async () => {
    const { owner, workspaceId } = await setup()
    const member = await person('member')
    await addWorkspaceMembership(connection.db, workspaceId, member, 'admin')
    const channelId = await channelIn(workspaceId, member)
    const { share, tokenDigest } = await make(member, workspaceId, channelId)
    const browser = digest()
    await openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest: browser })
    await submitGuestFeedback(connection.db, {
      shareId: share.id,
      tokenDigest,
      bindingDigest: browser,
      sealed: sealedText(),
    })
    const [pending] = (await listGuestFeedback(connection.db, member, workspaceId, share.id))!
    // The membership row goes without the lifecycle (as a direct removal would), so only the
    // re-check stands between the guest and the conversation.
    await connection.db
      .delete(workspaceMemberships)
      .where(
        and(
          eq(workspaceMemberships.workspaceId, workspaceId),
          eq(workspaceMemberships.userId, member.userId)
        )
      )
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: browser,
        })
      ).status
    ).toBe('missing')
    expect(
      await submitGuestFeedback(connection.db, {
        shareId: share.id,
        tokenDigest,
        bindingDigest: browser,
        sealed: sealedText(),
      })
    ).toBe('missing')
    expect(await listGuestFeedback(connection.db, member, workspaceId, share.id)).toBeUndefined()
    expect(
      await decideGuestFeedback(connection.db, member, workspaceId, pending!.id, 'dismissed')
    ).toBe(false)
    // The workspace owner never owned the share and cannot act on it either.
    expect(await listGuestFeedback(connection.db, owner, workspaceId, share.id)).toBeUndefined()
  })

  test('removing a member revokes their links in that workspace only', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const member = await person('leaving')
    await addWorkspaceMembership(connection.db, workspaceId, member, 'admin')
    const theirs = await make(member, workspaceId, channelId)
    const mine = await make(owner, workspaceId, channelId)
    await removeWorkspaceMembership(connection.db, workspaceId, member)
    expect((await row(theirs.share.id))!.revokedAt).not.toBeNull()
    expect((await row(theirs.share.id))!.sealed).toBeNull()
    expect((await row(mine.share.id))!.revokedAt).toBeNull()
  })

  test('only the owner, in the share’s own workspace, lists, revokes and decides', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const colleague = await person('colleague')
    await addWorkspaceMembership(connection.db, workspaceId, colleague, 'admin')
    const elsewhere = await workspaceFor(owner)
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    const browser = digest()
    await openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest: browser })
    await submitGuestFeedback(connection.db, {
      shareId: share.id,
      tokenDigest,
      bindingDigest: browser,
      sealed: sealedText(),
    })
    expect(await listGuestShares(connection.db, colleague, workspaceId, channelId)).toEqual([])
    expect(await revokeGuestShare(connection.db, colleague, workspaceId, share.id)).toBeUndefined()
    expect(await revokeGuestShare(connection.db, owner, elsewhere.id, share.id)).toBeUndefined()
    expect(await listGuestFeedback(connection.db, colleague, workspaceId, share.id)).toBeUndefined()
    expect(await listGuestFeedback(connection.db, owner, elsewhere.id, share.id)).toBeUndefined()
    const [waiting] = (await listGuestFeedback(connection.db, owner, workspaceId, share.id))!
    expect(
      await decideGuestFeedback(connection.db, colleague, workspaceId, waiting!.id, 'used')
    ).toBe(false)
    expect(await decideGuestFeedback(connection.db, owner, elsewhere.id, waiting!.id, 'used')).toBe(
      false
    )
    expect(await decideGuestFeedback(connection.db, owner, workspaceId, waiting!.id, 'used')).toBe(
      true
    )
    expect(await decideGuestFeedback(connection.db, owner, workspaceId, waiting!.id, 'used')).toBe(
      false
    )
    const revoked = await revokeGuestShare(connection.db, owner, workspaceId, share.id)
    expect(revoked!.revokedAt).not.toBeNull()
    expect((await row(share.id))!.sealed).toBeNull()
  })

  test('suggestions stop at the waiting bound', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    const browser = digest()
    await openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest: browser })
    const submit = () =>
      submitGuestFeedback(connection.db, {
        shareId: share.id,
        tokenDigest,
        bindingDigest: browser,
        sealed: sealedText(),
      })
    for (let index = 0; index < GUEST_FEEDBACK_PENDING_MAX; index += 1)
      expect(await submit()).toBe('queued')
    await expect(submit()).rejects.toMatchObject({
      name: 'GuestShareLimitError',
      limit: 'feedback',
    })
  })

  test('an archived workspace ends its links and makes no new ones', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    await archiveWorkspace(connection.db, workspaceId, owner)
    expect((await row(share.id))!.revokedAt).not.toBeNull()
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: digest(),
        })
      ).status
    ).toBe('missing')
    await expect(make(owner, workspaceId, channelId)).rejects.toThrow('Channel unavailable')
    await expect(listGuestShares(connection.db, owner, workspaceId, channelId)).rejects.toThrow(
      'Channel unavailable'
    )
  })

  test('a workspace waiting for deletion stops showing links and makes no new ones', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    await connection.db
      .update(workspaces)
      .set({ deletionRequestedAt: new Date() })
      .where(eq(workspaces.id, workspaceId))
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: digest(),
        })
      ).status
    ).toBe('missing')
    await expect(make(owner, workspaceId, channelId)).rejects.toThrow('Channel unavailable')
  })

  test('a temporary account cannot make a link', async () => {
    const temporary = (
      await createTemporaryUserSession(connection.db, {
        credentialDigest: `guest-temporary-${crypto.randomUUID()}`,
        expiresAt: new Date(Date.now() + 60_000),
      })
    ).principal
    const workspace = await workspaceFor(temporary)
    const channelId = await channelIn(workspace.id, temporary)
    await expect(make(temporary, workspace.id, channelId)).rejects.toThrow('Channel unavailable')
  })

  test('concurrent creates cannot pass the per-conversation cap together', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const results = await Promise.allSettled(
      Array.from({ length: GUEST_SHARES_PER_CHANNEL + 3 }, () =>
        make(owner, workspaceId, channelId)
      )
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(
      GUEST_SHARES_PER_CHANNEL
    )
    for (const result of results)
      if (result.status === 'rejected')
        expect(result.reason).toMatchObject({ name: 'GuestShareLimitError', limit: 'shares' })
  })

  test('a person’s live links are capped across conversations, and their day’s count too', async () => {
    const { owner, workspaceId } = await setup()
    const made: string[] = []
    let channelId = ''
    for (let index = 0; index < GUEST_SHARES_LIVE_PER_OWNER; index += 1) {
      if (index % GUEST_SHARES_PER_CHANNEL === 0) channelId = await channelIn(workspaceId, owner)
      made.push((await make(owner, workspaceId, channelId)).share.id)
    }
    const fresh = await channelIn(workspaceId, owner)
    await expect(make(owner, workspaceId, fresh)).rejects.toMatchObject({ limit: 'owner_live' })
    // Revoking frees a live slot, but every link made today still counts.
    for (const id of made) await revokeGuestShare(connection.db, owner, workspaceId, id)
    const remaining = GUEST_SHARES_CREATED_PER_OWNER_PER_DAY - GUEST_SHARES_LIVE_PER_OWNER
    for (let index = 0; index < remaining; index += 1) {
      const share = await make(owner, workspaceId, fresh)
      await revokeGuestShare(connection.db, owner, workspaceId, share.share.id)
    }
    await expect(make(owner, workspaceId, fresh)).rejects.toMatchObject({ limit: 'owner' })
    // A day later the count starts again.
    const tomorrow = new Date(Date.now() + 25 * HOUR)
    expect((await make(owner, workspaceId, fresh, { now: tomorrow })).share.id).toBeString()
  })

  test('a workspace’s live links and its day’s count are capped across its members', async () => {
    const { owner, workspaceId } = await setup()
    const members = await Promise.all([person('a'), person('b'), person('c')])
    for (const member of members)
      await addWorkspaceMembership(connection.db, workspaceId, member, 'admin')
    const everyone = [owner, ...members]
    let made = 0
    for (const member of everyone) {
      for (
        let index = 0;
        index < GUEST_SHARES_LIVE_PER_OWNER && made < GUEST_SHARES_LIVE_PER_WORKSPACE;
      ) {
        const channelId = await channelIn(workspaceId, member)
        for (
          let slot = 0;
          slot < GUEST_SHARES_PER_CHANNEL && index < GUEST_SHARES_LIVE_PER_OWNER;
          slot += 1
        ) {
          if (made >= GUEST_SHARES_LIVE_PER_WORKSPACE) break
          await make(member, workspaceId, channelId)
          index += 1
          made += 1
        }
      }
    }
    const last = members.at(-1)!
    const channelId = await channelIn(workspaceId, last)
    await expect(make(last, workspaceId, channelId)).rejects.toMatchObject({ limit: 'workspace' })
    // The day's count: revoked links made today, written straight in, fill the workspace's quota.
    await connection.db
      .update(conversationGuestShares)
      .set({ revokedAt: new Date(), sealed: null })
      .where(eq(conversationGuestShares.workspaceId, workspaceId))
    const filler = GUEST_SHARES_CREATED_PER_WORKSPACE_PER_DAY - made
    await connection.db.insert(conversationGuestShares).values(
      Array.from({ length: filler }, () => ({
        workspaceId,
        channelId,
        ownerUserId: owner.userId,
        tokenDigest: digest(),
        sealed: null,
        expiresAt: new Date(Date.now() + HOUR),
        revokedAt: new Date(),
      }))
    )
    const outsider = await person('d')
    await addWorkspaceMembership(connection.db, workspaceId, outsider, 'admin')
    await expect(make(outsider, workspaceId, channelId)).rejects.toMatchObject({
      limit: 'workspace',
    })
  })

  test('a create racing an archive waits for it and is refused', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { waited, creating } = await racing(
      (tx) =>
        tx.update(workspaces).set({ deletedAt: new Date() }).where(eq(workspaces.id, workspaceId)),
      () => make(owner, workspaceId, channelId)
    )
    expect(waited).toBe(true)
    await expect(creating).rejects.toThrow('Channel unavailable')
  })

  test('a create racing a member’s removal waits for it and is refused', async () => {
    const { workspaceId, channelId } = await setup()
    const member = await person('racing')
    await addWorkspaceMembership(connection.db, workspaceId, member, 'admin')
    const { waited, creating } = await racing(
      (tx) =>
        tx
          .delete(workspaceMemberships)
          .where(
            and(
              eq(workspaceMemberships.workspaceId, workspaceId),
              eq(workspaceMemberships.userId, member.userId)
            )
          ),
      () => make(member, workspaceId, channelId)
    )
    expect(waited).toBe(true)
    await expect(creating).rejects.toThrow('Channel unavailable')
  })

  test('deleting an account revokes every guest link it made, in every workspace', async () => {
    const first = await setup()
    const second = await setup()
    const leaving = await person('deleting')
    await addWorkspaceMembership(connection.db, first.workspaceId, leaving, 'admin')
    await addWorkspaceMembership(connection.db, second.workspaceId, leaving, 'admin')
    const here = await make(leaving, first.workspaceId, first.channelId)
    const there = await make(leaving, second.workspaceId, second.channelId)
    const others = await make(first.owner, first.workspaceId, first.channelId)
    const result = await deleteAccountForAuthIdentity(
      connection.db,
      identities.get(leaving.userId)!
    )
    expect(result.userFound).toBe(true)
    for (const id of [here.share.id, there.share.id]) {
      const stored = await row(id)
      expect(stored!.revokedAt).not.toBeNull()
      expect(stored!.sealed).toBeNull()
    }
    expect((await row(others.share.id))!.revokedAt).toBeNull()
  })

  const trail = async (workspaceId: string) =>
    (
      await connection.db
        .select()
        .from(conversationGuestShareEvents)
        .where(eq(conversationGuestShareEvents.workspaceId, workspaceId))
    )
      .toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(({ kind, shareId, actorUserId, ownerUserId }) => ({
        kind,
        shareId,
        actorUserId,
        ownerUserId,
      }))

  test('the audit trail records each link made, first opened, revoked and closed, once', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const start = Date.now()
    const at = (minutes: number) => new Date(start + minutes * 60_000)
    const { share, tokenDigest } = await make(owner, workspaceId, channelId, { now: at(0) })
    const browser = digest()
    for (const minute of [1, 2])
      await openGuestShare(
        connection.db,
        { shareId: share.id, tokenDigest, bindingDigest: browser },
        at(minute)
      )
    await revokeGuestShare(connection.db, owner, workspaceId, share.id, at(3))
    await revokeGuestShare(connection.db, owner, workspaceId, share.id, at(4))
    const stolen = await make(owner, workspaceId, channelId, { now: at(5) })
    await openGuestShare(
      connection.db,
      { shareId: stolen.share.id, tokenDigest: stolen.tokenDigest, bindingDigest: browser },
      at(6)
    )
    for (let attempt = 0; attempt < GUEST_SHARE_REFUSED_OPENS_MAX; attempt += 1)
      await openGuestShare(
        connection.db,
        { shareId: stolen.share.id, tokenDigest: stolen.tokenDigest, bindingDigest: digest() },
        at(7 + attempt)
      )
    const by = { ownerUserId: owner.userId }
    expect(await trail(workspaceId)).toEqual([
      { kind: 'created', shareId: share.id, actorUserId: owner.userId, ...by },
      { kind: 'opened', shareId: share.id, actorUserId: null, ...by },
      { kind: 'revoked', shareId: share.id, actorUserId: owner.userId, ...by },
      { kind: 'created', shareId: stolen.share.id, actorUserId: owner.userId, ...by },
      { kind: 'opened', shareId: stolen.share.id, actorUserId: null, ...by },
      { kind: 'closed', shareId: stolen.share.id, actorUserId: null, ...by },
    ])
    // Nothing a guest holds or sees is in the trail: its columns are ids, a kind and a time.
    expect(Object.keys(conversationGuestShareEvents).toSorted()).toEqual(
      expect.arrayContaining(['actorUserId', 'createdAt', 'kind', 'ownerUserId', 'shareId'])
    )
  })

  test('only owners and admins read the trail or switch links; a member is refused', async () => {
    const { owner, workspaceId } = await setup()
    const member = await person('plain')
    await addWorkspaceMembership(connection.db, workspaceId, member, 'member')
    const admin = await person('admin')
    await addWorkspaceMembership(connection.db, workspaceId, admin, 'admin')
    const outsider = await person('outsider')
    for (const who of [member, outsider]) {
      await expect(readGuestSharePolicy(connection.db, who, workspaceId)).rejects.toThrow(
        'Workspace unavailable'
      )
      await expect(setGuestSharePolicy(connection.db, who, workspaceId, false)).rejects.toThrow(
        'Workspace unavailable'
      )
    }
    expect(await readGuestSharePolicy(connection.db, owner, workspaceId)).toEqual({
      enabled: true,
      events: [],
    })
    expect((await setGuestSharePolicy(connection.db, admin, workspaceId, false)).enabled).toBe(
      false
    )
    expect((await readGuestSharePolicy(connection.db, owner, workspaceId)).enabled).toBe(false)
  })

  test('switching links off stops every live link and refuses new ones; on revives none', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const admin = await person('switching')
    await addWorkspaceMembership(connection.db, workspaceId, admin, 'admin')
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    const browser = digest()
    await openGuestShare(connection.db, { shareId: share.id, tokenDigest, bindingDigest: browser })
    await submitGuestFeedback(connection.db, {
      shareId: share.id,
      tokenDigest,
      bindingDigest: browser,
      sealed: sealedText(),
    })
    const elsewhere = await setup()
    const untouched = await make(elsewhere.owner, elsewhere.workspaceId, elsewhere.channelId)

    const off = await setGuestSharePolicy(connection.db, admin, workspaceId, false)
    expect(off.enabled).toBe(false)
    // The switch and the revokes it caused share one time; newest first after that.
    const [first, second, ...older] = off.events
    expect(older.map(({ kind }) => kind)).toEqual(['opened', 'created'])
    expect(
      [first!, second!]
        .toSorted((a, b) => a.kind.localeCompare(b.kind))
        .map((event) => ({
          kind: event.kind,
          shareId: event.shareId,
          actorName: event.actorName,
          ownerName: event.ownerName,
        }))
    ).toEqual([
      { kind: 'disabled', shareId: null, actorName: 'switching', ownerName: null },
      { kind: 'revoked', shareId: share.id, actorName: 'switching', ownerName: 'owner' },
    ])
    const stopped = await row(share.id)
    expect(stopped!.revokedAt).not.toBeNull()
    expect(stopped!.sealed).toBeNull()
    expect(
      await connection.db
        .select()
        .from(conversationGuestFeedback)
        .where(eq(conversationGuestFeedback.shareId, share.id))
    ).toHaveLength(0)
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: browser,
        })
      ).status
    ).toBe('missing')
    await expect(make(owner, workspaceId, channelId)).rejects.toBeInstanceOf(
      GuestSharesDisabledError
    )
    await expect(listGuestShares(connection.db, owner, workspaceId, channelId)).rejects.toThrow(
      'Channel unavailable'
    )
    // Another workspace's links are not this switch's business.
    expect((await row(untouched.share.id))!.revokedAt).toBeNull()

    // Switching off again changes nothing and records nothing.
    const again = await setGuestSharePolicy(connection.db, admin, workspaceId, false)
    expect(again.events).toHaveLength(off.events.length)

    const on = await setGuestSharePolicy(connection.db, owner, workspaceId, true)
    expect(on.enabled).toBe(true)
    expect(on.events[0]).toMatchObject({ kind: 'enabled', actorName: 'owner' })
    expect((await row(share.id))!.revokedAt).not.toBeNull()
    const fresh = await make(owner, workspaceId, channelId)
    expect(fresh.share.revokedAt).toBeNull()
  })

  test('a link made before a switch that is only in the table is refused to guests', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { share, tokenDigest } = await make(owner, workspaceId, channelId)
    // A row written outside `setGuestSharePolicy` (as a racing create would see it) still stops opens.
    await connection.db
      .insert(workspaceGuestSharePolicies)
      .values({ workspaceId, guestSharesEnabled: false })
    expect(
      (
        await openGuestShare(connection.db, {
          shareId: share.id,
          tokenDigest,
          bindingDigest: digest(),
        })
      ).status
    ).toBe('missing')
  })

  test('a create racing the switch waits for it and is refused', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const { waited, creating } = await racing(
      async (tx) => {
        await tx
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .for('update')
        await tx
          .insert(workspaceGuestSharePolicies)
          .values({ workspaceId, guestSharesEnabled: false })
      },
      () => make(owner, workspaceId, channelId)
    )
    expect(waited).toBe(true)
    await expect(creating).rejects.toBeInstanceOf(GuestSharesDisabledError)
  })

  test('the sweep drops audit events past their retention, and only those', async () => {
    const { owner, workspaceId, channelId } = await setup()
    const now = new Date()
    await make(owner, workspaceId, channelId, { now })
    const later = new Date(now.getTime() + 2 * HOUR)
    await make(owner, workspaceId, channelId, { now: later })
    // Earlier tests left many events behind; sweep until a pass comes back short, as the cron does.
    const cutoff = new Date(now.getTime() + GUEST_SHARE_EVENT_RETENTION_MS + HOUR)
    let swept = await sweepGuestShares(connection.db, cutoff)
    while (swept.events === GUEST_SHARE_SWEEP_BATCH)
      swept = await sweepGuestShares(connection.db, cutoff)
    const left = await trail(workspaceId)
    expect(left).toHaveLength(1)
  })
})
