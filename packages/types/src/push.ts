/**
 * Notifications on a phone or in a browser that is not open (adea#431). Shared by the store, the
 * hosted routes, the service worker's page side and the desktop app, which reports what its own
 * machine saw.
 *
 * A push never carries private content: it is empty (web) or a fixed sentence and a random notice id
 * (iOS, Android). Where a notice leads is asked for when it is opened, and checked again then.
 */
import {
  defaultNotificationPreferences,
  normalizeQuietHours,
  type QuietHours,
} from './notification-preferences.js'

export const pushPlatforms = ['web', 'ios', 'android'] as const
export type PushPlatform = (typeof pushPlatforms)[number]

/** Which build of the phone app registered: each is its own app to Apple, under its own app id. */
const pushAppChannels = ['dev', 'preview', 'production'] as const
export type PushAppChannel = (typeof pushAppChannels)[number]

export function isPushAppChannel(value: unknown): value is PushAppChannel {
  return typeof value === 'string' && (pushAppChannels as readonly string[]).includes(value)
}

export const pushNoticeKinds = [
  'awaiting_approval',
  'awaiting_input',
  'ready_for_review',
  'completed',
  'failed',
  'check_actionable',
  'reply',
  'device_request',
  'summary',
] as const
export type PushNoticeKind = (typeof pushNoticeKinds)[number]

export function isPushNoticeKind(value: unknown): value is PushNoticeKind {
  return typeof value === 'string' && (pushNoticeKinds as readonly string[]).includes(value)
}

/** Fixed, value-free text: no title, name, message or path, because a lock screen shows it. */
export const PUSH_NOTICE_BODIES: Readonly<Record<PushNoticeKind, string>> = Object.freeze({
  awaiting_approval: 'A task needs your approval.',
  awaiting_input: 'A task needs your input.',
  ready_for_review: 'A task is ready for review.',
  completed: 'A task finished.',
  failed: 'A task hit an error.',
  check_actionable: 'An automation found something.',
  reply: 'You have a new reply.',
  device_request: 'A device is asking to connect.',
  summary: 'You have updates from while you were away.',
})

/** Work is blocked on the person, so these break through quiet hours and are never held back. */
export function isPushDecision(kind: PushNoticeKind): boolean {
  return kind === 'awaiting_approval' || kind === 'awaiting_input' || kind === 'device_request'
}

/** What one device asked to be told. Each phone or browser keeps its own. */
export type PushPreferences = Readonly<{
  approvals: boolean
  input: boolean
  finished: boolean
  errors: boolean
  replies: boolean
  /** Phones only: the quiet notification and widget that count work, kept current while Octy is closed. */
  progress: boolean
  quietHours: QuietHours
}>

export const defaultPushPreferences: PushPreferences = Object.freeze({
  approvals: true,
  input: true,
  finished: true,
  errors: true,
  replies: true,
  progress: false,
  quietHours: defaultNotificationPreferences.quietHours,
})

export function normalizePushPreferences(value: unknown): PushPreferences {
  const candidate =
    value && typeof value === 'object' ? (value as Partial<Record<string, unknown>>) : {}
  const read = (key: Exclude<keyof PushPreferences, 'quietHours'>) =>
    typeof candidate[key] === 'boolean'
      ? (candidate[key] as boolean)
      : (defaultPushPreferences[key] as boolean)
  return Object.freeze({
    approvals: read('approvals'),
    input: read('input'),
    finished: read('finished'),
    errors: read('errors'),
    replies: read('replies'),
    progress: read('progress'),
    quietHours: normalizeQuietHours(candidate.quietHours),
  })
}

/** The choices one save is about; a page may hold older values of the others. */
export type PushPreferencesChange = Readonly<
  Partial<Omit<PushPreferences, 'quietHours'>> & { quietHours?: Partial<QuietHours> }
>

export function changePushPreferences(
  preferences: PushPreferences,
  change: PushPreferencesChange
): PushPreferences {
  return normalizePushPreferences({
    ...preferences,
    ...change,
    quietHours: { ...preferences.quietHours, ...change.quietHours },
  })
}

const PREFERENCE: Readonly<Record<PushNoticeKind, keyof PushPreferences | null>> = {
  awaiting_approval: 'approvals',
  device_request: 'approvals',
  awaiting_input: 'input',
  ready_for_review: 'finished',
  completed: 'finished',
  check_actionable: 'finished',
  failed: 'errors',
  reply: 'replies',
  // Only sent for notices the device had already asked for.
  summary: null,
}

export function pushPreferenceAllows(preferences: PushPreferences, kind: PushNoticeKind): boolean {
  const key = PREFERENCE[kind]
  return key === null || preferences[key] === true
}

/** One registered device as its own account sees it: never its address. */
export type PushDeviceView = Readonly<{
  id: string
  platform: PushPlatform
  preferences: PushPreferences
  timeZone: string
}>

/** The ids a notice leads to. Never a title, name or text. */
export type PushNoticeLink = Readonly<{
  workspaceId?: string
  channelId?: string
  taskId?: string
  runtimeSessionId?: string
}>

/** One notice as the signed-in device reads it. */
export type PushNotice = Readonly<{
  id: string
  kind: PushNoticeKind
  createdAt: string
  expiresAt: string
}>

/** How long a notice stays openable: an old approval or answer is never presented as current. */
export const PUSH_NOTICE_LIFETIME_MS = 24 * 60 * 60_000
/** A device that has not opened Octy for this long stops being sent anything. */
export const PUSH_DEVICE_LIFETIME_MS = 60 * 24 * 60 * 60_000
/** At most this many devices per account; the one unused for longest goes first. */
export const PUSH_DEVICE_LIMIT = 10
