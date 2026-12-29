import type { UserPrincipalRef } from '@adea-ai/types'
import { quietHoursActive } from '@adea-ai/types/notification-preferences'
import {
  changePushPreferences,
  defaultPushPreferences,
  isPushDecision,
  normalizePushPreferences,
  PUSH_DEVICE_LIFETIME_MS,
  PUSH_DEVICE_LIMIT,
  PUSH_NOTICE_LIFETIME_MS,
  pushPreferenceAllows,
  type PushAppChannel,
  type PushDeviceView,
  type PushNotice,
  type PushNoticeKind,
  type PushNoticeLink,
  type PushPlatform,
  type PushPreferences,
  type PushPreferencesChange,
} from '@adea-ai/types/push'
import { and, desc, eq, gt, inArray, isNull, lt, ne, notInArray, notLike, sql } from 'drizzle-orm'

import type { AgentHqDatabase, AgentHqTransaction } from './connection'
import { classifyWorkspaceEventsForUser } from './event-visibility'
import {
  leadTurnIntents,
  pushDevices,
  pushNotices,
  tasks,
  users,
  workspaceMemberships,
} from './schema'

/** Ordinary notices one device is sent per window; the rest wait for one summary (as adea#439). */
export const PUSH_WINDOW_MS = 10 * 60_000
export const PUSH_WINDOW_LIMIT = 3
/** How far back a woken service worker looks for what it was woken for. */
const PUSH_PENDING_MS = 60 * 60_000
const PUSH_PENDING_LIMIT = 5
/** A notice is kept this long after it expires, so the same fact seen late still sends nothing. */
const PUSH_NOTICE_KEEP_MS = 7 * 24 * 60 * 60_000
/** A fact that comes back sooner than this is the same one, read out of order. */
const PUSH_AGAIN_MS = 5_000

export type PushAddress = Readonly<{
  platform: PushPlatform
  address: string
  /** APNs only. */
  /** The phone app's build, on iOS only. */
  channel: PushAppChannel | null
}>

/** One push to send: where, and which notice it is for. */
export type PushDelivery = PushAddress &
  Readonly<{ deviceId: string; noticeId: string; kind: PushNoticeKind }>

type DeviceRow = typeof pushDevices.$inferSelect

const view = (row: DeviceRow): PushDeviceView =>
  Object.freeze({
    id: row.id,
    platform: row.platform,
    preferences: normalizePushPreferences(row.preferences),
    timeZone: row.timeZone,
  })

/**
 * Registers this device for the signed-in account, or renews it. `deviceId` names the row it had
 * before, so a rotated token replaces the old one and keeps its choices. An address another account
 * left behind moves to this one with fresh choices. Null when the account is gone.
 */
export function registerPushDevice(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  input: PushAddress &
    Readonly<{
      deviceId?: string
      preferences?: PushPreferences
      /** Changes the stored choices, so another page's stay; without any, `preferences`. */
      change?: PushPreferencesChange
      /** The sign-in asking, whose end also ends this registration. */
      sessionId: string | null
      timeZone: string
    }>,
  now: Date = new Date()
): Promise<PushDeviceView | null> {
  return database.transaction(async (transaction) => {
    const [user] = await transaction
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, principal.userId), isNull(users.disabledAt)))
      .for('no key update')
    if (!user) return null
    const owned = await transaction
      .select()
      .from(pushDevices)
      .where(eq(pushDevices.userId, user.id))
    const previous =
      owned.find((row) => row.address === input.address) ??
      owned.find((row) => row.id === input.deviceId && row.platform === input.platform)
    await transaction
      .delete(pushDevices)
      .where(
        and(
          eq(pushDevices.address, input.address),
          previous ? ne(pushDevices.id, previous.id) : undefined
        )
      )
    const stored = previous && normalizePushPreferences(previous.preferences)
    const preferences =
      (input.change ? (stored ?? input.preferences) : (input.preferences ?? stored)) ??
      defaultPushPreferences
    const values = {
      platform: input.platform,
      address: input.address,
      channel: input.channel,
      preferences: input.change ? changePushPreferences(preferences, input.change) : preferences,
      sessionId: input.sessionId,
      timeZone: input.timeZone,
      lastSeenAt: now,
    }
    const [row] = previous
      ? await transaction
          .update(pushDevices)
          .set(values)
          .where(eq(pushDevices.id, previous.id))
          .returning()
      : await transaction
          .insert(pushDevices)
          .values({ ...values, userId: user.id })
          .returning()
    if (!row) return null
    const kept = await transaction
      .select({ id: pushDevices.id })
      .from(pushDevices)
      .where(eq(pushDevices.userId, user.id))
      .orderBy(desc(pushDevices.lastSeenAt), desc(pushDevices.id))
      .limit(PUSH_DEVICE_LIMIT)
    await transaction.delete(pushDevices).where(
      and(
        eq(pushDevices.userId, user.id),
        ne(pushDevices.id, row.id),
        notInArray(
          pushDevices.id,
          kept.map(({ id }) => id)
        )
      )
    )
    return view(row)
  })
}

/** This account's device, or null: an id another account holds reads as absent. */
export async function readPushDevice(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  deviceId: string
): Promise<PushDeviceView | null> {
  const [row] = await database
    .select()
    .from(pushDevices)
    .where(and(eq(pushDevices.id, deviceId), eq(pushDevices.userId, principal.userId)))
  return row ? view(row) : null
}

/** Stops sending to one device. True when it was this account's. */
export async function removePushDevice(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  deviceId: string
): Promise<boolean> {
  const rows = await database
    .delete(pushDevices)
    .where(and(eq(pushDevices.id, deviceId), eq(pushDevices.userId, principal.userId)))
    .returning({ id: pushDevices.id })
  return rows.length > 0
}

/** Stops sending to the devices of a sign-in that ended, wherever it was ended from. */
export async function removeSessionPushDevices(
  database: AgentHqDatabase,
  sessionId: string
): Promise<void> {
  await database.delete(pushDevices).where(eq(pushDevices.sessionId, sessionId))
}

/**
 * Forgets devices whose push service said the address is gone. The address is compared too, so a
 * device that registered a new one while the push was on its way is kept.
 */
export async function forgetPushAddresses(
  database: AgentHqDatabase,
  gone: readonly Pick<PushDelivery, 'address'>[]
): Promise<void> {
  if (!gone.length) return
  await database.delete(pushDevices).where(
    inArray(
      pushDevices.address,
      gone.map(({ address }) => address)
    )
  )
}

/**
 * Leaves what a busy push service did not take for each device's next summary. A decision is no
 * update: a summary sent later would not say that something waits.
 */
export async function holdPushes(
  database: AgentHqDatabase,
  busy: readonly Pick<PushDelivery, 'address' | 'kind'>[]
): Promise<void> {
  const addresses = busy.flatMap(({ address, kind }) => (isPushDecision(kind) ? [] : [address]))
  if (!addresses.length) return
  await database
    .update(pushDevices)
    .set({ held: sql`${pushDevices.held} + 1` })
    .where(inArray(pushDevices.address, addresses))
}

export type PushNoticeInput = Readonly<{
  userId: string
  kind: PushNoticeKind
  /** The stable name of the fact: the same key never sends twice. */
  eventKey: string
  /** The name of this occurrence, for a fact that can come back after it was settled. */
  again?: string
  link: PushNoticeLink
}>

function deliveryTo(device: DeviceRow, noticeId: string, kind: PushNoticeKind): PushDelivery {
  return {
    deviceId: device.id,
    platform: device.platform,
    address: device.address,
    channel: device.channel,
    noticeId,
    kind,
  }
}

/** Whether this device is told now, told later in a summary, or not told. */
function decide(
  device: DeviceRow,
  kind: PushNoticeKind,
  now: Date
): 'send' | 'send_counted' | 'hold' | 'skip' {
  const preferences = normalizePushPreferences(device.preferences)
  if (!pushPreferenceAllows(preferences, kind)) return 'skip'
  if (isPushDecision(kind)) return 'send'
  if (quietHoursActive(preferences.quietHours, now, device.timeZone)) return 'hold'
  return windowOpen(device, now) && device.windowSends >= PUSH_WINDOW_LIMIT
    ? 'hold'
    : 'send_counted'
}

const windowOpen = (device: DeviceRow, now: Date) =>
  device.windowStartedAt !== null &&
  now.getTime() - device.windowStartedAt.getTime() < PUSH_WINDOW_MS

const counted = (device: DeviceRow, now: Date) =>
  windowOpen(device, now)
    ? { windowSends: device.windowSends + 1 }
    : { windowSends: 1, windowStartedAt: now }

/**
 * Records one fact for one person and says which of their devices to send it to. Nothing is written
 * when they have no device, may not see what it is about, or were told already. A person with no
 * device costs one indexed read.
 */
export async function recordPushNotice(
  database: AgentHqDatabase,
  input: PushNoticeInput,
  now: Date = new Date()
): Promise<readonly PushDelivery[]> {
  const live = and(
    eq(pushDevices.userId, input.userId),
    gt(pushDevices.lastSeenAt, new Date(now.getTime() - PUSH_DEVICE_LIFETIME_MS))
  )
  const [any] = await database
    .select({ id: pushDevices.id })
    .from(pushDevices)
    .innerJoin(users, and(eq(users.id, pushDevices.userId), isNull(users.disabledAt)))
    .where(live)
    .limit(1)
  if (!any) return []
  if (!(await stillVisible(database, input.userId, input.link, now))) return []
  return database.transaction(async (transaction) => {
    if (input.link.workspaceId) {
      const [member] = await transaction
        .select({ id: workspaceMemberships.id })
        .from(workspaceMemberships)
        .where(
          and(
            eq(workspaceMemberships.workspaceId, input.link.workspaceId),
            eq(workspaceMemberships.userId, input.userId)
          )
        )
      if (!member) return []
    }
    const notice =
      (await insertNotice(transaction, input, now)) ??
      (input.again && (await cameBack(transaction, input, now))
        ? await insertNotice(transaction, { ...input, eventKey: input.again }, now)
        : undefined)
    if (!notice) return []
    // In id order, as every run takes them, so two facts at once never wait for each other.
    const devices = await transaction
      .select()
      .from(pushDevices)
      .where(live)
      .orderBy(pushDevices.id)
      .for('update')
    const deliveries: PushDelivery[] = []
    for (const device of devices) {
      const decision = decide(device, input.kind, now)
      if (decision === 'skip') continue
      if (decision !== 'hold') deliveries.push(deliveryTo(device, notice, input.kind))
      if (decision === 'send') continue
      await transaction
        .update(pushDevices)
        .set(decision === 'hold' ? { held: device.held + 1 } : counted(device, now))
        .where(eq(pushDevices.id, device.id))
    }
    return deliveries
  })
}

/** Whether the fact was last told about long enough ago to have been settled since. */
async function cameBack(
  transaction: AgentHqTransaction,
  { userId, eventKey }: PushNoticeInput,
  now: Date
): Promise<boolean> {
  // One at a time: a page that read the same wait at this moment may know it by another name.
  await transaction
    .select({ id: pushNotices.id })
    .from(pushNotices)
    .where(and(eq(pushNotices.userId, userId), eq(pushNotices.eventKey, eventKey)))
    .for('update')
  const [recent] = await transaction
    .select({ id: pushNotices.id })
    .from(pushNotices)
    .where(
      and(
        eq(pushNotices.userId, userId),
        gt(pushNotices.createdAt, new Date(now.getTime() - PUSH_AGAIN_MS)),
        sql`starts_with(${pushNotices.eventKey}, ${eventKey})`
      )
    )
    .limit(1)
  return !recent
}

async function insertNotice(
  transaction: AgentHqTransaction,
  input: PushNoticeInput,
  now: Date
): Promise<string | undefined> {
  const [notice] = await transaction
    .insert(pushNotices)
    .values({
      userId: input.userId,
      kind: input.kind,
      eventKey: input.eventKey,
      workspaceId: input.link.workspaceId ?? null,
      channelId: input.link.channelId ?? null,
      taskId: input.link.taskId ?? null,
      runtimeSessionId: input.link.runtimeSessionId ?? null,
      createdAt: now,
      expiresAt: new Date(now.getTime() + PUSH_NOTICE_LIFETIME_MS),
    })
    .onConflictDoNothing({ target: [pushNotices.userId, pushNotices.eventKey] })
    .returning({ id: pushNotices.id })
  return notice?.id
}

/**
 * The phones of these people that keep a count of their work on screen (adea#498). They are told
 * only to ask for it again, so quiet hours and the sending limit, which spare a person noise, do not
 * apply.
 */
export async function pushGlanceTargets(
  database: AgentHqDatabase,
  userIds: readonly string[],
  now: Date = new Date()
): Promise<readonly PushAddress[]> {
  if (!userIds.length) return []
  return database
    .select({
      platform: pushDevices.platform,
      address: pushDevices.address,
      channel: pushDevices.channel,
    })
    .from(pushDevices)
    .innerJoin(users, and(eq(users.id, pushDevices.userId), isNull(users.disabledAt)))
    .where(
      and(
        inArray(pushDevices.userId, [...new Set(userIds)]),
        ne(pushDevices.platform, 'web'),
        gt(pushDevices.lastSeenAt, new Date(now.getTime() - PUSH_DEVICE_LIFETIME_MS)),
        sql`${pushDevices.preferences} @> '{"progress": true}'::jsonb`
      )
    )
}

/** Something a lead turn's machine reported that its person may want to know. */
export type LeadTurnPushFact = Readonly<{
  kind: PushNoticeKind
  eventKey: string
  /** As in `PushNoticeInput`. */
  again?: string
  /** The job of the turn it is about; its Task is then what the notice opens. */
  delegationId?: string
}>

/**
 * Addresses a turn's facts to the person who started it, never to whoever's browser carried the
 * machine's answer. Empty, after one read, when that person has no device.
 */
export async function leadTurnPushTargets(
  database: AgentHqDatabase,
  workspaceId: string,
  intentId: string,
  facts: readonly LeadTurnPushFact[]
): Promise<readonly PushNoticeInput[]> {
  const [turn] = await database
    .select({ userId: leadTurnIntents.actorUserId, channelId: leadTurnIntents.channelId })
    .from(leadTurnIntents)
    .innerJoin(pushDevices, eq(pushDevices.userId, leadTurnIntents.actorUserId))
    .where(and(eq(leadTurnIntents.id, intentId), eq(leadTurnIntents.workspaceId, workspaceId)))
    .limit(1)
  if (!turn) return []
  const delegations = facts.flatMap(({ delegationId }) => delegationId ?? [])
  const jobs = delegations.length
    ? await database
        .select({ id: tasks.id, delegationId: tasks.leadDelegationId })
        .from(tasks)
        .where(
          and(eq(tasks.workspaceId, workspaceId), inArray(tasks.leadDelegationId, delegations))
        )
    : []
  return facts.map(({ kind, eventKey, again, delegationId }) => {
    const taskId = jobs.find((job) => delegationId && job.delegationId === delegationId)?.id
    return {
      userId: turn.userId,
      kind,
      eventKey,
      ...(again ? { again } : {}),
      link: { workspaceId, channelId: turn.channelId, ...(taskId ? { taskId } : {}) },
    }
  })
}

/**
 * One summary for each device whose held notices may go out now: quiet hours are over, its window
 * has room, and something it still wants is still there to see. Locked rows are another run's, so
 * overlapping runs send one summary.
 */
export async function takeHeldPushSummaries(
  database: AgentHqDatabase,
  now: Date = new Date(),
  pageSize = 100
): Promise<readonly PushDelivery[]> {
  const deliveries: PushDelivery[] = []
  // Every held device is looked at, so ones still in their quiet hours never stand before others.
  for (let after: string | undefined; ;) {
    const page = await takeHeldPage(database, now, pageSize, after)
    deliveries.push(...page.deliveries)
    if (!page.last) return deliveries
    after = page.last
  }
}

/** Whether an update this device asked for, of those a summary stands for, may still be seen. */
async function hasUpdateToSummarize(
  database: AgentHqDatabase,
  device: DeviceRow,
  now: Date
): Promise<boolean> {
  const preferences = normalizePushPreferences(device.preferences)
  const updates = await database
    .selectDistinct({
      kind: pushNotices.kind,
      workspaceId: pushNotices.workspaceId,
      channelId: pushNotices.channelId,
      taskId: pushNotices.taskId,
    })
    .from(pushNotices)
    .where(
      and(
        eq(pushNotices.userId, device.userId),
        gt(pushNotices.expiresAt, now),
        // A device's own summary is not an update; one a computer reported is.
        notLike(pushNotices.eventKey, 'summary:%')
      )
    )
  for (const { kind, workspaceId, channelId, taskId } of updates) {
    if (isPushDecision(kind) || !pushPreferenceAllows(preferences, kind)) continue
    const link = {
      ...(workspaceId ? { workspaceId } : {}),
      ...(channelId ? { channelId } : {}),
      ...(taskId ? { taskId } : {}),
    }
    if (await stillVisible(database, device.userId, link, now)) return true
  }
  return false
}

async function takeHeldPage(
  database: AgentHqDatabase,
  now: Date,
  limit: number,
  after: string | undefined
): Promise<Readonly<{ deliveries: readonly PushDelivery[]; last: string | undefined }>> {
  // Read before the rows are locked: what a person may see is decided in a transaction of its own.
  const seen = await database
    .select()
    .from(pushDevices)
    .where(and(gt(pushDevices.held, 0), after ? gt(pushDevices.id, after) : undefined))
    .orderBy(pushDevices.id)
    .limit(limit)
  if (!seen.length) return { deliveries: [], last: undefined }
  const settled = new Map<string, number>()
  for (const device of seen)
    if (
      decide(device, 'summary', now) === 'send_counted' &&
      !(await hasUpdateToSummarize(database, device, now))
    )
      settled.set(device.id, device.held)
  return database.transaction(async (transaction) => {
    const waiting = await transaction
      .select()
      .from(pushDevices)
      .where(
        and(
          gt(pushDevices.held, 0),
          inArray(
            pushDevices.id,
            seen.map(({ id }) => id)
          )
        )
      )
      .orderBy(pushDevices.id)
      .for('update', { skipLocked: true })
    const deliveries: PushDelivery[] = []
    for (const device of waiting) {
      if (decide(device, 'summary', now) !== 'send_counted') continue
      if (settled.has(device.id)) {
        // One more was held since that was read: the next run looks again.
        if (settled.get(device.id) === device.held)
          await transaction
            .update(pushDevices)
            .set({ held: 0 })
            .where(eq(pushDevices.id, device.id))
        continue
      }
      const notice = await insertNotice(
        transaction,
        {
          userId: device.userId,
          kind: 'summary',
          eventKey: `summary:${device.id}:${now.getTime()}`,
          link: {},
        },
        now
      )
      if (!notice) continue
      await transaction
        .update(pushDevices)
        .set({ held: 0, ...counted(device, now) })
        .where(eq(pushDevices.id, device.id))
      deliveries.push(deliveryTo(device, notice, 'summary'))
    }
    return { deliveries, last: seen.at(-1)?.id }
  })
}

/** Deletes notices long past their expiry and devices nobody has opened Octy on for months. */
export async function prunePush(
  database: AgentHqDatabase,
  now: Date = new Date()
): Promise<Readonly<{ notices: number; devices: number }>> {
  const notices = await database
    .delete(pushNotices)
    .where(lt(pushNotices.expiresAt, new Date(now.getTime() - PUSH_NOTICE_KEEP_MS)))
    .returning({ id: pushNotices.id })
  const devices = await database
    .delete(pushDevices)
    .where(lt(pushDevices.lastSeenAt, new Date(now.getTime() - PUSH_DEVICE_LIFETIME_MS)))
    .returning({ id: pushDevices.id })
  return { notices: notices.length, devices: devices.length }
}

type NoticeRow = typeof pushNotices.$inferSelect

const linkOf = (row: NoticeRow): PushNoticeLink => ({
  ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
  ...(row.channelId ? { channelId: row.channelId } : {}),
  ...(row.taskId ? { taskId: row.taskId } : {}),
  ...(row.runtimeSessionId ? { runtimeSessionId: row.runtimeSessionId } : {}),
})

/**
 * Whether the person may still see what the notice is about, decided now by the same rules as the
 * workspace event stream: a membership, project or conversation lost since then hides it.
 */
async function stillVisible(
  database: AgentHqDatabase,
  userId: string,
  { workspaceId, channelId, taskId }: PushNoticeLink,
  occurredAt: Date
): Promise<boolean> {
  if (!workspaceId) return true
  const deliveries = await classifyWorkspaceEventsForUser(database, workspaceId, userId, [
    {
      actor: null,
      aggregateId: channelId ?? taskId ?? workspaceId,
      aggregateType: channelId ? 'channel' : taskId ? 'task' : 'workspace',
      correlationId: null,
      eventId: channelId ?? taskId ?? workspaceId,
      eventType: 'push.notice',
      occurredAt,
      payload: { ...(channelId ? { channelId } : {}), ...(taskId ? { taskId } : {}) },
      schemaVersion: 1,
      workspaceSequence: 1,
    },
  ])
  return deliveries?.[0]?.kind === 'deliver'
}

/**
 * What a woken browser should show: the newest notices this device asked for and may still see. The
 * push itself was empty, so this is where an old or revoked device learns nothing.
 */
export async function pendingPushNotices(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  deviceId: string,
  now: Date = new Date()
): Promise<readonly PushNotice[] | null> {
  const device = await readPushDevice(database, principal, deviceId)
  if (!device) return null
  const quiet = quietHoursActive(device.preferences.quietHours, now, device.timeZone)
  const rows = await database
    .select()
    .from(pushNotices)
    .where(
      and(
        eq(pushNotices.userId, principal.userId),
        gt(pushNotices.expiresAt, now),
        gt(pushNotices.createdAt, new Date(now.getTime() - PUSH_PENDING_MS)),
        // Another device's summary is not this one's; a computer's is for all of them.
        sql`(${pushNotices.kind} <> 'summary' or ${pushNotices.eventKey} like 'desktop:%' or ${pushNotices.eventKey} like ${`summary:${device.id}:%`})`
      )
    )
    .orderBy(desc(pushNotices.createdAt))
    .limit(PUSH_PENDING_LIMIT * 2)
  const notices: PushNotice[] = []
  let summarized = false
  for (const row of rows) {
    if (notices.length === PUSH_PENDING_LIMIT) break
    // This device's summary stands for the ordinary updates before it.
    if (summarized && !isPushDecision(row.kind)) continue
    if (!pushPreferenceAllows(device.preferences, row.kind)) continue
    if (quiet && !isPushDecision(row.kind)) continue
    if (!(await stillVisible(database, row.userId, linkOf(row), row.createdAt))) continue
    notices.push({
      id: row.id,
      kind: row.kind,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    })
    summarized ||= row.eventKey.startsWith(`summary:${device.id}:`)
  }
  return notices
}

export type OpenedPushNotice =
  | Readonly<{ state: 'open' | 'expired'; kind: PushNoticeKind; link: PushNoticeLink }>
  /** Not this account's, deleted, or about something it may no longer see. */
  | Readonly<{ state: 'unavailable' }>

/** Where a tapped notice leads, checked again now. */
export async function openPushNotice(
  database: AgentHqDatabase,
  principal: UserPrincipalRef,
  noticeId: string,
  now: Date = new Date()
): Promise<OpenedPushNotice> {
  const [row] = await database
    .select()
    .from(pushNotices)
    .where(and(eq(pushNotices.id, noticeId), eq(pushNotices.userId, principal.userId)))
  if (!row || !(await stillVisible(database, row.userId, linkOf(row), row.createdAt)))
    return { state: 'unavailable' }
  return {
    state: row.expiresAt > now ? 'open' : 'expired',
    kind: row.kind,
    link: linkOf(row),
  }
}
