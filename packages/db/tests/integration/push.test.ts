// Push devices and notices (adea#431): one send per fact, each device's own choices, quiet hours,
// the sending limit, rotated tokens, revoked devices and what a notice may still open. Needs
// DATABASE_URL.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import type { UserPrincipalRef } from '@adea-ai/types'
import {
  defaultPushPreferences,
  PUSH_DEVICE_LIFETIME_MS,
  PUSH_DEVICE_LIMIT,
  PUSH_NOTICE_LIFETIME_MS,
  type PushPreferences,
} from '@adea-ai/types/push'
import { eq, inArray } from 'drizzle-orm'

import { deleteAccountForAuthIdentity } from '../../src/account-deletion'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createUserWithAuthIdentity } from '../../src/identity'
import {
  forgetPushAddresses,
  openPushNotice,
  pendingPushNotices,
  prunePush,
  PUSH_WINDOW_LIMIT,
  PUSH_WINDOW_MS,
  readPushDevice,
  recordPushNotice,
  registerPushDevice,
  removePushDevice,
  removeSessionPushDevices,
  takeHeldPushSummaries,
} from '../../src/push'
import {
  authIdentities,
  pushDevices,
  pushNotices,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'

const connectionUrl = process.env.DATABASE_URL
const NOON = new Date('2026-12-24T12:00:00Z')
const address = () => `https://push.example.test/${crypto.randomUUID()}`
const at = (ms: number) => new Date(NOON.getTime() + ms)

describe.skipIf(!connectionUrl)('push devices and notices', () => {
  let connection: DatabaseConnection
  const userIds: string[] = []
  const workspaceIds: string[] = []

  beforeAll(() => {
    connection = createDatabase(connectionUrl!)
  })
  afterAll(async () => {
    if (workspaceIds.length)
      await connection.db.delete(workspaces).where(inArray(workspaces.id, workspaceIds))
    if (userIds.length) {
      await connection.db.delete(authIdentities).where(inArray(authIdentities.userId, userIds))
      await connection.db.delete(users).where(inArray(users.id, userIds))
    }
    await connection.close()
  })

  async function user() {
    const subject = `push-${crypto.randomUUID()}`
    const principal = await createUserWithAuthIdentity(connection.db, {
      identity: { provider: 'better-auth', subject },
    })
    userIds.push(principal.userId)
    return { principal, subject }
  }
  async function device(
    principal: UserPrincipalRef,
    preferences: Partial<PushPreferences> = {},
    now = NOON,
    sessionId: string | null = null
  ) {
    const registered = await registerPushDevice(
      connection.db,
      principal,
      {
        platform: 'web',
        address: address(),
        channel: null,
        sessionId,
        preferences: { ...defaultPushPreferences, ...preferences },
        timeZone: 'UTC',
      },
      now
    )
    return registered!
  }
  const record = (
    principal: UserPrincipalRef,
    eventKey: string,
    kind: Parameters<typeof recordPushNotice>[1]['kind'] = 'completed',
    now = NOON,
    link = {}
  ) => recordPushNotice(connection.db, { userId: principal.userId, kind, eventKey, link }, now)

  test('one fact is sent once to every device, however often it is seen', async () => {
    const { principal } = await user()
    expect(await record(principal, 'before-any-device')).toEqual([])
    const first = await device(principal)
    const second = await device(principal)
    const seen = await Promise.all([
      record(principal, 'turn-1'),
      record(principal, 'turn-1'),
      record(principal, 'turn-1'),
    ])
    expect(
      seen
        .flat()
        .map(({ deviceId }) => deviceId)
        .toSorted()
    ).toEqual([first.id, second.id].toSorted())
    expect(await record(principal, 'turn-1', 'completed', at(1000))).toEqual([])
  })

  test('a device hears only what it asked for', async () => {
    const { principal } = await user()
    const quiet = await device(principal, { finished: false })
    const all = await device(principal)
    expect((await record(principal, 'a')).map(({ deviceId }) => deviceId)).toEqual([all.id])
    expect(
      (await record(principal, 'b', 'failed')).map(({ deviceId }) => deviceId).toSorted()
    ).toEqual([all.id, quiet.id].toSorted())
    const pending = await pendingPushNotices(connection.db, principal, quiet.id, NOON)
    expect(pending?.map(({ kind }) => kind)).toEqual(['failed'])
  })

  test('activity on a computer is one summary on the phone, even for an unknown kind', async () => {
    const { principal } = await user()
    const phone = await device(principal)
    expect(await record(principal, 'desktop:hash', 'summary')).toHaveLength(1)
    expect(await record(principal, 'desktop:hash', 'summary')).toEqual([])
    const pending = await pendingPushNotices(connection.db, principal, phone.id, NOON)
    expect(pending?.map(({ kind }) => kind)).toEqual(['summary'])
  })

  test('quiet hours hold ordinary updates for one summary and let decisions through', async () => {
    const { principal } = await user()
    const phone = await device(principal, {
      quietHours: { enabled: true, from: '11:00', to: '13:00', timeZone: '' },
    })
    expect(await record(principal, 'done-1')).toEqual([])
    expect(await record(principal, 'done-2')).toEqual([])
    expect(await record(principal, 'ask', 'awaiting_approval')).toHaveLength(1)
    const pending = await pendingPushNotices(connection.db, principal, phone.id, NOON)
    expect(pending?.map(({ kind }) => kind)).toEqual(['awaiting_approval'])

    const mine = async (now: Date) =>
      (await takeHeldPushSummaries(connection.db, now)).filter(
        ({ deviceId }) => deviceId === phone.id
      )
    expect(await mine(at(1000))).toEqual([])
    const after = at(61 * 60_000)
    const both = await Promise.all([mine(after), mine(after)])
    expect(both.flat()).toMatchObject([{ kind: 'summary', deviceId: phone.id }])
    expect(await mine(at(62 * 60_000))).toEqual([])
  })

  test('a burst is limited, and the rest waits for the window to pass', async () => {
    const { principal } = await user()
    const phone = await device(principal)
    const sent = []
    for (let index = 0; index < PUSH_WINDOW_LIMIT + 2; index += 1)
      sent.push(...(await record(principal, `burst-${index}`)))
    expect(sent).toHaveLength(PUSH_WINDOW_LIMIT)
    expect(await record(principal, 'burst-ask', 'awaiting_input')).toHaveLength(1)
    const later = await takeHeldPushSummaries(connection.db, at(PUSH_WINDOW_MS))
    expect(later.filter(({ deviceId }) => deviceId === phone.id)).toHaveLength(1)
  })

  test('a rotated token keeps its device and choices, and the old one is gone', async () => {
    const { principal } = await user()
    const before = await device(principal, { errors: false })
    const rotated = await registerPushDevice(connection.db, principal, {
      deviceId: before.id,
      platform: 'web',
      address: address(),
      channel: null,
      sessionId: null,
      timeZone: 'Europe/Madrid',
    })
    expect(rotated).toMatchObject({ id: before.id, timeZone: 'Europe/Madrid' })
    expect(rotated?.preferences.errors).toBe(false)
    const rows = await connection.db
      .select()
      .from(pushDevices)
      .where(eq(pushDevices.userId, principal.userId))
    expect(rows).toHaveLength(1)
  })

  test('a browser another account signs in on stops telling the first one', async () => {
    const [first, second] = [await user(), await user()]
    const shared = address()
    const input = {
      platform: 'web',
      address: shared,
      channel: null,
      sessionId: null,
      timeZone: '',
    } as const
    const old = await registerPushDevice(connection.db, first.principal, {
      ...input,
      preferences: { ...defaultPushPreferences, replies: false },
    })
    const now = await registerPushDevice(connection.db, second.principal, {
      ...input,
      deviceId: old!.id,
    })
    expect(now!.id).not.toBe(old!.id)
    expect(now!.preferences.replies).toBe(true)
    expect(await record(first.principal, 'x')).toEqual([])
    expect(await readPushDevice(connection.db, first.principal, now!.id)).toBeNull()
    expect(await removePushDevice(connection.db, first.principal, now!.id)).toBe(false)
  })

  test('a removed, gone or long unused device is sent nothing', async () => {
    const { principal } = await user()
    const removed = await device(principal)
    expect(await removePushDevice(connection.db, principal, removed.id)).toBe(true)
    expect(await pendingPushNotices(connection.db, principal, removed.id, NOON)).toBeNull()
    await device(principal)
    const [push] = await record(principal, 'gone')
    await forgetPushAddresses(connection.db, [push!])
    expect(await record(principal, 'after-gone')).toEqual([])
    await device(principal, {}, at(-PUSH_DEVICE_LIFETIME_MS - 1000))
    expect(await record(principal, 'unused')).toEqual([])
  })

  test('a sign-in that ended from anywhere takes its device with it', async () => {
    const { principal } = await user()
    const [here, lost] = [crypto.randomUUID(), crypto.randomUUID()]
    const kept = await device(principal, {}, NOON, here)
    await device(principal, {}, NOON, lost)
    await removeSessionPushDevices(connection.db, lost)
    expect((await record(principal, 'after')).map(({ deviceId }) => deviceId)).toEqual([kept.id])
  })

  test('devices in quiet hours never hold back another person’s summary', async () => {
    const quietHours = { enabled: true, from: '11:00', to: '13:00', timeZone: '' }
    const ready: string[] = []
    for (let index = 0; index < 6; index += 1) {
      const { principal } = await user()
      const phone = await device(principal, { quietHours })
      await record(principal, 'held')
      if (index % 3) continue
      await connection.db
        .update(pushDevices)
        .set({ preferences: { ...defaultPushPreferences } })
        .where(eq(pushDevices.id, phone.id))
      ready.push(phone.id)
    }
    const sent = await takeHeldPushSummaries(connection.db, at(1000), 2)
    expect(sent.map(({ deviceId }) => deviceId)).toEqual(expect.arrayContaining(ready))
  })

  test('an account keeps its most recent devices only', async () => {
    const { principal } = await user()
    const oldest = await device(principal, {}, at(-60_000))
    for (let index = 0; index < PUSH_DEVICE_LIMIT; index += 1)
      await device(principal, {}, at(index))
    const rows = await connection.db
      .select({ id: pushDevices.id })
      .from(pushDevices)
      .where(eq(pushDevices.userId, principal.userId))
    expect(rows).toHaveLength(PUSH_DEVICE_LIMIT)
    expect(rows.map(({ id }) => id)).not.toContain(oldest.id)
  })

  test('a notice opens for its person while they may see it, and not after', async () => {
    const [owner, stranger] = [await user(), await user()]
    const [workspace] = await connection.db
      .insert(workspaces)
      .values({
        name: 'Push',
        idempotencyKey: `push-${crypto.randomUUID()}`,
        ownerUserId: owner.principal.userId,
      })
      .returning({ id: workspaces.id })
    workspaceIds.push(workspace!.id)
    await connection.db.insert(workspaceMemberships).values({
      workspaceId: workspace!.id,
      userId: owner.principal.userId,
      role: 'owner',
    })
    const phone = await device(owner.principal)
    await device(stranger.principal)
    const link = { workspaceId: workspace!.id, taskId: crypto.randomUUID() }
    expect(await record(stranger.principal, 't', 'failed', NOON, link)).toEqual([])
    const [push] = await record(owner.principal, 't', 'failed', NOON, link)
    const open = (principal: UserPrincipalRef, now = NOON) =>
      openPushNotice(connection.db, principal, push!.noticeId, now)
    expect(await open(owner.principal)).toEqual({ state: 'open', kind: 'failed', link })
    expect(await open(stranger.principal)).toEqual({ state: 'unavailable' })
    expect((await open(owner.principal, at(PUSH_NOTICE_LIFETIME_MS))).state).toBe('expired')

    await connection.db
      .delete(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspace!.id))
    expect(await open(owner.principal)).toEqual({ state: 'unavailable' })
    expect(await pendingPushNotices(connection.db, owner.principal, phone.id, NOON)).toEqual([])
  })

  test('deleting the account ends its devices and notices; pruning drops old ones', async () => {
    const { principal, subject } = await user()
    await device(principal)
    await record(principal, 'last')
    await deleteAccountForAuthIdentity(connection.db, { provider: 'better-auth', subject })
    for (const table of [pushDevices, pushNotices])
      expect(
        await connection.db.select().from(table).where(eq(table.userId, principal.userId))
      ).toEqual([])
    expect(
      await registerPushDevice(connection.db, principal, {
        platform: 'web',
        address: address(),
        channel: null,
        timeZone: '',
      })
    ).toBeNull()

    const other = await user()
    await device(other.principal)
    await record(other.principal, 'old')
    expect((await prunePush(connection.db, at(PUSH_NOTICE_LIFETIME_MS))).notices).toBe(0)
    expect((await prunePush(connection.db, at(9 * 24 * 60 * 60_000))).notices).toBeGreaterThan(0)
  })
})
