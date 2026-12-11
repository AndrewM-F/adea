import { defaultAppIcon, isAppIconVariant } from '@adea-ai/app-ui/lib/app-icon'
import { isExecutionMode } from '@adea-ai/types/execution-mode'
import { normalizeNotificationPreferences } from '@adea-ai/types/notification-preferences'
import {
  DEFAULT_SANDBOX_HARNESSES,
  isSandboxHarnessId,
  isSandboxSource,
} from '@adea-ai/types/sandbox-preferences'

import {
  defaultWorkspacePreferences,
  type WorkspacePreferences,
  type WorkspaceSettingsProvider,
} from './platform'
import {
  isWindowOpacityChoice,
  normalizeWindowGlass,
  normalizeWindowTransparency,
} from './window-opacity'

export class PreferenceSaveOutcomeUnknown extends Error {
  constructor(message = 'Preference save outcome is unknown', options?: ErrorOptions) {
    super(message, options)
    this.name = 'PreferenceSaveOutcomeUnknown'
  }
}

export function normalizeWorkspacePreferences(value: unknown): WorkspacePreferences {
  if (!value || typeof value !== 'object') return defaultWorkspacePreferences
  const candidate = value as Partial<WorkspacePreferences>
  return Object.freeze({
    ...normalizeNotificationPreferences(candidate),
    appIcon: isAppIconVariant(candidate.appIcon) ? candidate.appIcon : defaultAppIcon,
    dictationLocale:
      typeof candidate.dictationLocale === 'string'
        ? candidate.dictationLocale.trim().slice(0, 35)
        : '',
    privateNotificationPreviews:
      typeof candidate.privateNotificationPreviews === 'boolean'
        ? candidate.privateNotificationPreviews
        : false,
    windowOpacity: isWindowOpacityChoice(candidate.windowOpacity)
      ? candidate.windowOpacity
      : 'system',
    windowTransparency: normalizeWindowTransparency(candidate.windowTransparency),
    windowGlass: normalizeWindowGlass(candidate.windowGlass),
    executionMode: isExecutionMode(candidate.executionMode) ? candidate.executionMode : null,
    worktrees:
      candidate.worktrees === 'on' || candidate.worktrees === 'off' ? candidate.worktrees : 'auto',
    worktreeCopyEnv:
      typeof candidate.worktreeCopyEnv === 'boolean' ? candidate.worktreeCopyEnv : true,
    worktreeFolder:
      typeof candidate.worktreeFolder === 'string' &&
      /^(?:\/|[A-Za-z]:[\\/])/.test(candidate.worktreeFolder) &&
      candidate.worktreeFolder.length <= 4096
        ? candidate.worktreeFolder
        : '',
    sandboxSource: isSandboxSource(candidate.sandboxSource) ? candidate.sandboxSource : 'clone',
    sandboxHarnesses: Array.isArray(candidate.sandboxHarnesses)
      ? Object.freeze(
          [...new Set(candidate.sandboxHarnesses)].filter((id): id is string =>
            isSandboxHarnessId(id)
          )
        )
      : DEFAULT_SANDBOX_HARNESSES,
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
