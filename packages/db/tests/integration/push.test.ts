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
  type PushPreferencesChange,
} from '@adea-ai/types/push'
import { eq, inArray } from 'drizzle-orm'

import { deleteAccountForAuthIdentity } from '../../src/account-deletion'
import { createDatabase, type DatabaseConnection } from '../../src/connection'
import { createUserWithAuthIdentity } from '../../src/identity'
import {
  forgetPushAddresses,
  holdPushes,
  openPushNotice,
  pendingPushNotices,
  prunePush,
  pushGlanceTargets,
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
  channelParticipants,
  channels,
  projectMembers,
  projects,
  pushDevices,
  pushNotices,
  users,
  workspaceMemberships,
  workspaces,
} from '../../src/schema'
import { waitsOnLock } from '../fixtures/database-waits'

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
    if (workspaceIds.length) {
      for (const table of [channels, projects, workspaceMemberships])
        await connection.db.delete(table).where(inArray(table.workspaceId, workspaceIds))
      await connection.db.delete(workspaces).where(inArray(workspaces.id, workspaceIds))
    }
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

  /** A conversation in a members-only project, with one person of the workspace in both. */
  async function conversation() {
    const [owner, member] = [await user(), await user()]
    const { db } = connection
    const [workspace] = await db
      .insert(workspaces)
      .values({
        name: 'Push',
        idempotencyKey: `push-${crypto.randomUUID()}`,
        ownerUserId: owner.principal.userId,
      })
      .returning({ id: workspaces.id })
    const workspaceId = workspace!.id
    workspaceIds.push(workspaceId)
    const { userId } = member.principal
    await db.insert(workspaceMemberships).values([
      { workspaceId, userId: owner.principal.userId, role: 'owner' },
      { workspaceId, userId, role: 'member' },
    ])
    const [project] = await db
      .insert(projects)
      .values({ iconKey: 'lock', name: 'Members', visibility: 'members', workspaceId })
      .returning({ id: projects.id })
    await db
      .insert(projectMembers)
      .values({ projectId: project!.id, role: 'viewer', userId, workspaceId })
    const [channel] = await db
      .insert(channels)
      .values({
        idempotencyKey: 'conversation',
        kind: 'project',
        projectId: project!.id,
        title: 'Conversation',
        visibility: 'participants',
        workspaceId,
      })
      .returning({ id: channels.id })
    const channelId = channel!.id
    await db
      .insert(channelParticipants)
      .values({ channelId, principalKind: 'user', userId, workspaceId })
    return {
      principal: member.principal,
      link: { workspaceId, channelId },
      leaveConversation: () =>
        db.delete(channelParticipants).where(eq(channelParticipants.channelId, channelId)),
      leaveProject: () =>
        db.delete(projectMembers).where(eq(projectMembers.projectId, project!.id)),
    }
  }

  for (const place of ['conversation', 'project'] as const)
    test(`a person who left the ${place} is told nothing more about it`, async () => {
      const { principal, link, ...leave } = await conversation()
      await device(principal)
      expect(await record(principal, 'before', 'reply', NOON, link)).toHaveLength(1)
      await (place === 'project' ? leave.leaveProject() : leave.leaveConversation())
      expect(await record(principal, 'after', 'reply', NOON, link)).toEqual([])
    })

  test('only phones that keep a count on screen are told to ask again', async () => {
    const { principal } = await user()
    const phone = (preferences: Partial<PushPreferences>, now = NOON) =>
      registerPushDevice(
        connection.db,
        principal,
        {
          platform: 'android',
          address: address(),
          channel: null,
          sessionId: 'sign-in',
          preferences: { ...defaultPushPreferences, ...preferences },
          timeZone: 'UTC',
        },
        now
      )
    const targets = async () =>
      (await pushGlanceTargets(connection.db, [principal.userId, principal.userId], NOON)).length
    await device(principal, { progress: true })
    await phone({})
    await phone({ progress: true }, at(-PUSH_DEVICE_LIFETIME_MS - 1))
    expect(await targets()).toBe(0)
    await phone({ progress: true })
    expect(await targets()).toBe(1)
    // The sign-in ended, from here or from another device.
    await removeSessionPushDevices(connection.db, 'sign-in')
    expect(await targets()).toBe(0)
  })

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

  test('a second question in the same turn is told once more, however often it is seen', async () => {
    const { principal } = await user()
    await device(principal)
    const ask = (again: string | undefined, now: Date) =>
      recordPushNotice(
        connection.db,
        {
          userId: principal.userId,
          kind: 'awaiting_input',
          eventKey: 'turn:waiting',
          ...(again ? { again: `turn:waiting:${again}` } : {}),
          link: {},
        },
        now
      )
    expect(await ask('first', NOON)).toHaveLength(1)
    expect(await ask(undefined, at(4000))).toEqual([])
    // An older answer that landed late made the same wait look new.
    expect(await ask('late', at(4000))).toEqual([])
    const second = await Promise.all([ask('second', at(60_000)), ask('second', at(60_000))])
    expect(second.flat()).toHaveLength(1)
    expect(await ask('late', at(62_000))).toEqual([])
    expect(await ask(undefined, at(90_000))).toEqual([])
    expect(await ask('third', at(120_000))).toHaveLength(1)
    // Two pages that read the turn at once may each know the wait by another name.
    const names = ['a', 'b', 'c', 'd'].map((name) => ask(name, at(180_000)))
    expect((await Promise.all(names)).flat()).toHaveLength(1)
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

  test('a summary goes out only for updates the person may still see and still wants', async () => {
    const quietHours = { enabled: true, from: '11:00', to: '13:00', timeZone: '' }
    const after = at(61 * 60_000)
    const [left, stopped, stays] = [
      await conversation(),
      await conversation(),
      await conversation(),
    ]
    const held = []
    for (const { principal, link } of [left, stopped, stays]) {
      const phone = await device(principal, { quietHours })
      expect(await record(principal, 'held', 'reply', NOON, link)).toEqual([])
      held.push(phone.id)
    }
    await left.leaveConversation()
    await connection.db
      .update(pushDevices)
      .set({ preferences: { ...defaultPushPreferences, quietHours, replies: false } })
      .where(eq(pushDevices.id, held[1]!))
    const sent = (await takeHeldPushSummaries(connection.db, after)).map(({ deviceId }) => deviceId)
    expect(held.filter((id) => sent.includes(id))).toEqual([held[2]!])
    // What was held is settled either way, so nothing is left to look at again.
    const rows = await connection.db
      .select({ held: pushDevices.held })
      .from(pushDevices)
      .where(inArray(pushDevices.id, held))
    expect(rows.map((row) => row.held)).toEqual([0, 0, 0])
  })

  test('an update no service took goes out in the next summary', async () => {
    const { principal } = await user()
    const phone = await device(principal)
    const [push] = await record(principal, 'busy')
    // A decision is not an update a summary speaks for.
    const [ask] = await record(principal, 'ask', 'awaiting_input')
    await holdPushes(connection.db, [ask!])
    const mine = async (now: Date) =>
      (await takeHeldPushSummaries(connection.db, now)).filter(
        ({ deviceId }) => deviceId === phone.id
      )
    expect(await mine(at(60_000))).toEqual([])
    await holdPushes(connection.db, [push!])
    const [summary] = await mine(at(60 * 60_000))
    expect(summary).toMatchObject({ kind: 'summary', address: push!.address })
    expect(await mine(at(2 * 60 * 60_000))).toEqual([])
    await holdPushes(connection.db, [summary!])
    expect(await mine(at(3 * 60 * 60_000))).toHaveLength(1)
    // It ends with the updates themselves.
    await holdPushes(connection.db, [summary!])
    expect(await mine(at(PUSH_NOTICE_LIFETIME_MS + 1000))).toEqual([])
  })

  test('a browser shows a summary in place of the updates it stands for', async () => {
    const { principal } = await user()
    const phone = await device(principal, {
      quietHours: { enabled: true, from: '11:00', to: '12:30', timeZone: '' },
    })
    await record(principal, 'held-1', 'completed', at(10 * 60_000))
    await record(principal, 'held-2', 'reply', at(20 * 60_000))
    const morning = at(31 * 60_000)
    await takeHeldPushSummaries(connection.db, morning)
    const kinds = async (now: Date) =>
      (await pendingPushNotices(connection.db, principal, phone.id, now))?.map(({ kind }) => kind)
    expect(await kinds(morning)).toEqual(['summary'])
    const later = at(35 * 60_000)
    await record(principal, 'later', 'failed', later)
    expect(await kinds(later)).toEqual(['failed', 'summary'])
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

  test('two pages that change different choices keep both', async () => {
    const { principal } = await user()
    const input = {
      platform: 'web',
      address: address(),
      channel: null,
      sessionId: null,
      timeZone: 'UTC',
    } as const
    // Each page sends every choice as it read them, and the one it changed.
    const shown = (await registerPushDevice(connection.db, principal, input))!.preferences
    const save = (change: PushPreferencesChange) =>
      registerPushDevice(connection.db, principal, { ...input, preferences: shown, change })
    await Promise.all([save({ replies: false }), save({ quietHours: { enabled: true } })])
    const last = await save({ quietHours: { from: '21:00' } })
    expect(last?.preferences).toEqual({
      ...defaultPushPreferences,
      replies: false,
      quietHours: { ...defaultPushPreferences.quietHours, enabled: true, from: '21:00' },
    })
    // A renewal changes nothing, whatever this browser remembers.
    const renewed = await registerPushDevice(connection.db, principal, {
      ...input,
      preferences: shown,
      change: {},
    })
    expect(renewed?.preferences).toEqual(last!.preferences)
    // With nothing stored, what the page showed is kept.
    await removePushDevice(connection.db, principal, last!.id)
    const again = await registerPushDevice(connection.db, principal, {
      ...input,
      preferences: last!.preferences,
      change: { errors: false },
    })
    expect(again?.preferences).toEqual({ ...last!.preferences, errors: false })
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

  test('two facts at once take a person’s devices in the same order, so neither is lost', async () => {
    const { principal: person } = await user()
    // Stored from the highest id down, so the stored order is the reverse of the id order.
    const ids = Array.from({ length: 4 }, () => crypto.randomUUID()).toSorted()
    for (const id of ids.toReversed())
      await connection.db.insert(pushDevices).values({
        id,
        userId: person.userId,
        platform: 'web',
        address: address(),
        preferences: defaultPushPreferences,
        lastSeenAt: NOON,
      })
    let telling: ReturnType<typeof recordPushNotice> | undefined
    await connection.db.transaction(async (first) => {
      await first.select().from(pushDevices).where(eq(pushDevices.id, ids[0]!)).for('update')
      telling = recordPushNotice(
        connection.db,
        { userId: person.userId, kind: 'awaiting_approval', eventKey: 'order', link: {} },
        NOON
      )
      expect(await waitsOnLock(connection.db, telling, 'the second fact')).toBe(true)
      // Waiting for the first device, it holds none of the later ones.
      const free = await first
        .select({ id: pushDevices.id })
        .from(pushDevices)
        .where(eq(pushDevices.userId, person.userId))
        .orderBy(pushDevices.id)
        .for('update', { skipLocked: true })
      expect(free.map(({ id }) => id)).toEqual(ids)
    })
    expect((await telling!).map(({ deviceId }) => deviceId)).toEqual(ids)
  })

  test('a device that registers while held summaries go out keeps nobody waiting', async () => {
    const { principal: person } = await user()
    const phone = await device(person)
    const laptop = await device(person)
    // A summary goes out only for an update that may still be seen.
    await record(person, 'held update')
    await connection.db.update(pushDevices).set({ held: 2 }).where(eq(pushDevices.id, laptop.id))
    await connection.db.transaction(async (transaction) => {
      await registerPushDevice(
        transaction as never,
        person,
        {
          platform: 'web',
          address: address(),
          channel: null,
          deviceId: phone.id,
          sessionId: null,
          timeZone: 'UTC',
        },
        NOON
      )
      const summaries = takeHeldPushSummaries(connection.db, NOON)
      expect(await waitsOnLock(connection.db, summaries, 'the summaries')).toBe(false)
      expect((await summaries).map(({ deviceId }) => deviceId)).toContain(laptop.id)
    })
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
