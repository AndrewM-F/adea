import { defaultAppIcon, isAppIconVariant } from '@adea-ai/app-ui/lib/app-icon'

import {
  defaultWorkspacePreferences,
  type WorkspacePreferences,
  type WorkspaceSettingsProvider,
} from './platform'

export function normalizeWorkspacePreferences(value: unknown): WorkspacePreferences {
  if (!value || typeof value !== 'object') return defaultWorkspacePreferences
  const candidate = value as Partial<WorkspacePreferences>
  return Object.freeze({
    appIcon: isAppIconVariant(candidate.appIcon) ? candidate.appIcon : defaultAppIcon,
    dictationLocale:
      typeof candidate.dictationLocale === 'string'
        ? candidate.dictationLocale.trim().slice(0, 35)
        : '',
    notifyFinished: typeof candidate.notifyFinished === 'boolean' ? candidate.notifyFinished : true,
    notifyApprovals:
      typeof candidate.notifyApprovals === 'boolean' ? candidate.notifyApprovals : true,
    notifyInput: typeof candidate.notifyInput === 'boolean' ? candidate.notifyInput : true,
    notifyErrors: typeof candidate.notifyErrors === 'boolean' ? candidate.notifyErrors : true,
    notificationSound:
      typeof candidate.notificationSound === 'boolean' ? candidate.notificationSound : true,
    privateNotificationPreviews:
      typeof candidate.privateNotificationPreviews === 'boolean'
        ? candidate.privateNotificationPreviews
        : false,
    windowSurface:
      candidate.windowSurface === 'frosted' || candidate.windowSurface === 'opaque'
        ? candidate.windowSurface
        : 'theme',
    version: 1,
  })
}

export function createBrowserSettingsProvider(
  storage?: Pick<Storage, 'getItem' | 'setItem'>
): WorkspaceSettingsProvider {
  const key = 'adea:workspace-preferences:v1'
  const resolveStorage = () => storage ?? window.localStorage
  return Object.freeze({
    async load() {
      try {
        return normalizeWorkspacePreferences(JSON.parse(resolveStorage().getItem(key) ?? 'null'))
      } catch {
        return defaultWorkspacePreferences
      }
    },
    async save(preferences) {
      const normalized = normalizeWorkspacePreferences(preferences)
      resolveStorage().setItem(key, JSON.stringify(normalized))
      return normalized
    },
  })
}
