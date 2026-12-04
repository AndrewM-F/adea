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

/** The notification settings shared by workspace preferences and the native shell. */
export type NotificationPreferenceValues = Readonly<
  Record<NotificationSwitch, boolean> & { completionSound: CompletionSound }
>

/** Missing or malformed notification switches default to on, and the completion sound to the chime. */
export const defaultNotificationPreferences: NotificationPreferenceValues = Object.freeze({
  notifyFinished: true,
  notifyApprovals: true,
  notifyInput: true,
  notifyErrors: true,
  notificationSound: true,
  completionSound: 'chime',
})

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
  })
}
