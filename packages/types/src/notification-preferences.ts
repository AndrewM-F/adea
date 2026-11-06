/** The notification settings shared by workspace preferences and the native shell. */
export type NotificationPreferenceValues = Readonly<{
  notifyFinished: boolean
  notifyApprovals: boolean
  notifyInput: boolean
  notifyErrors: boolean
  notificationSound: boolean
}>

/** Missing or malformed notification switches default to on. */
export const defaultNotificationPreferences: NotificationPreferenceValues = Object.freeze({
  notifyFinished: true,
  notifyApprovals: true,
  notifyInput: true,
  notifyErrors: true,
  notificationSound: true,
})

function readPreference(
  candidate: Partial<Record<keyof NotificationPreferenceValues, unknown>>,
  key: keyof NotificationPreferenceValues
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
  })
}
