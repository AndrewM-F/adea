/**
 * The chime played when a turn finishes while ADEA is in the background or the session is not the
 * one on screen. `custom` plays the file the person added in Settings; `off` plays nothing.
 */
export const completionSounds = ['off', 'chime', 'bell', 'pop', 'custom'] as const
export type CompletionSound = (typeof completionSounds)[number]

export function isCompletionSound(value: unknown): value is CompletionSound {
  return typeof value === 'string' && (completionSounds as readonly string[]).includes(value)
}

type NotificationSwitch =
  | 'notifyFinished'
  | 'notifyApprovals'
  | 'notifyInput'
  | 'notifyErrors'
  | 'notificationSound'

/**
 * Quiet hours: between `from` and `to` (24-hour `HH:MM`, wall clock in `timeZone`) ordinary updates
 * wait and arrive as one summary afterwards. A window that crosses midnight is overnight. An empty
 * `timeZone` follows the computer's own zone, so a trip or a DST change moves the window with it.
 * Approvals and input requests are the explicit exception: they always notify.
 */
export type QuietHours = Readonly<{
  enabled: boolean
  from: string
  to: string
  timeZone: string
}>

/** Every half hour of the day, as `HH:MM` with a 12-hour label. */
export const QUIET_HOUR_OPTIONS: readonly Readonly<{
  value: string
  label: string
}>[] = Object.freeze(
  Array.from({ length: 48 }, (_, index) => {
    const hours = Math.floor(index / 2)
    const minutes = index % 2 ? '30' : '00'
    const value = `${String(hours).padStart(2, '0')}:${minutes}`
    const label = `${hours % 12 || 12}:${minutes} ${hours < 12 ? 'AM' : 'PM'}`
    return { value, label }
  })
)

/** The events an Agent's Customize dialog lets the person choose, one switch each. */
export const agentNotificationEvents = [
  'needsDecision',
  'readyForReview',
  'finished',
  'automationFinding',
] as const
export type AgentNotificationEvent = (typeof agentNotificationEvents)[number]
export type AgentNotificationChoices = Readonly<Record<AgentNotificationEvent, boolean>>

/**
 * Per-agent defaults: a task that needs a decision or is ready for review notifies, a finished task
 * only when the person turned it on, and an automation only when its check found something.
 */
export const defaultAgentNotificationChoices: AgentNotificationChoices = Object.freeze({
  needsDecision: true,
  readyForReview: true,
  finished: false,
  automationFinding: true,
})

/** How many agents keep their own choices; older entries beyond it fall back to the defaults. */
export const AGENT_NOTIFICATION_LIMIT = 200

/** The notification settings shared by workspace preferences and the native shell. */
export type NotificationPreferenceValues = Readonly<
  Record<NotificationSwitch, boolean> & {
    completionSound: CompletionSound
    quietHours: QuietHours
    /** Choices by agent id; an agent with no entry uses `defaultAgentNotificationChoices`. */
    agentNotifications: Readonly<Record<string, AgentNotificationChoices>>
  }
>

export const defaultQuietHours: QuietHours = Object.freeze({
  enabled: false,
  from: '22:00',
  to: '07:00',
  timeZone: '',
})

/** Missing or malformed notification switches default to on, and the completion sound to the chime. */
export const defaultNotificationPreferences: NotificationPreferenceValues = Object.freeze({
  notifyFinished: true,
  notifyApprovals: true,
  notifyInput: true,
  notifyErrors: true,
  notificationSound: true,
  completionSound: 'chime',
  quietHours: defaultQuietHours,
  agentNotifications: Object.freeze({}),
})

const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/

/** A zone the runtime knows, or empty for the computer's own. */
export function isKnownTimeZone(value: string): boolean {
  if (!value || value.length > 64) return false
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone !== ''
  } catch {
    return false
  }
}

const clock = (input: unknown, fallback: string) =>
  typeof input === 'string' && CLOCK.test(input) ? input : fallback

export function normalizeQuietHours(value: unknown): QuietHours {
  if (!value || typeof value !== 'object') return defaultQuietHours
  const candidate = value as Partial<Record<keyof QuietHours, unknown>>
  const timeZone =
    typeof candidate.timeZone === 'string' && isKnownTimeZone(candidate.timeZone)
      ? candidate.timeZone
      : ''
  return Object.freeze({
    enabled: candidate.enabled === true,
    from: clock(candidate.from, defaultQuietHours.from),
    to: clock(candidate.to, defaultQuietHours.to),
    timeZone,
  })
}

function clockMinutes(value: string): number {
  const [hours, minutes] = value.split(':').map(Number)
  return (hours ?? 0) * 60 + (minutes ?? 0)
}

/** The wall-clock minute of the day in `timeZone`, DST included; an unknown zone reads as UTC. */
export function wallClockMinutes(now: Date, timeZone: string): number {
  let parts: Intl.DateTimeFormatPart[]
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now)
  } catch {
    return now.getUTCHours() * 60 + now.getUTCMinutes()
  }
  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0) % 24
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? 0)
  return hour * 60 + minute
}

/** Whether quiet hours hold at `now`. A window whose end is before its start runs overnight. */
export function quietHoursActive(quiet: QuietHours, now: Date, systemTimeZone: string): boolean {
  if (!quiet.enabled || quiet.from === quiet.to) return false
  const minute = wallClockMinutes(now, quiet.timeZone || systemTimeZone)
  const from = clockMinutes(quiet.from)
  const to = clockMinutes(quiet.to)
  return from < to ? minute >= from && minute < to : minute >= from || minute < to
}

/** One agent's switches; a missing or malformed switch takes its default. */
export function normalizeAgentNotificationChoices(value: unknown): AgentNotificationChoices {
  const candidate =
    value && typeof value === 'object' ? (value as Partial<Record<string, unknown>>) : {}
  const read = (key: AgentNotificationEvent) =>
    typeof candidate[key] === 'boolean'
      ? (candidate[key] as boolean)
      : defaultAgentNotificationChoices[key]
  return Object.freeze({
    needsDecision: read('needsDecision'),
    readyForReview: read('readyForReview'),
    finished: read('finished'),
    automationFinding: read('automationFinding'),
  })
}

const AGENT_ID = /^[A-Za-z0-9_.:-]{1,128}$/

function normalizeAgentNotifications(
  value: unknown
): Readonly<Record<string, AgentNotificationChoices>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return Object.freeze({})
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([id]) => AGENT_ID.test(id))
    .slice(-AGENT_NOTIFICATION_LIMIT)
  return Object.freeze(
    Object.fromEntries(
      entries.map(([id, choices]) => [id, normalizeAgentNotificationChoices(choices)])
    )
  )
}

/** The switches one agent's events follow. */
export function agentNotificationChoices(
  preferences: Pick<NotificationPreferenceValues, 'agentNotifications'>,
  agentId: string
): AgentNotificationChoices {
  return Object.hasOwn(preferences.agentNotifications, agentId)
    ? preferences.agentNotifications[agentId]!
    : defaultAgentNotificationChoices
}

function readPreference(
  candidate: Partial<Record<keyof NotificationPreferenceValues, unknown>>,
  key: NotificationSwitch
): boolean {
  const value = candidate[key]
  return typeof value === 'boolean' ? value : defaultNotificationPreferences[key]
}

/** Project the notification fields from untrusted saved preferences. */
export function normalizeNotificationPreferences(value: unknown): NotificationPreferenceValues {
  if (!value || typeof value !== 'object') return defaultNotificationPreferences

  const candidate = value as Partial<Record<keyof NotificationPreferenceValues, unknown>>
  return Object.freeze({
    notifyFinished: readPreference(candidate, 'notifyFinished'),
    notifyApprovals: readPreference(candidate, 'notifyApprovals'),
    notifyInput: readPreference(candidate, 'notifyInput'),
    notifyErrors: readPreference(candidate, 'notifyErrors'),
    notificationSound: readPreference(candidate, 'notificationSound'),
    completionSound: isCompletionSound(candidate.completionSound)
      ? candidate.completionSound
      : defaultNotificationPreferences.completionSound,
    quietHours: normalizeQuietHours(candidate.quietHours),
    agentNotifications: normalizeAgentNotifications(candidate.agentNotifications),
  })
}
