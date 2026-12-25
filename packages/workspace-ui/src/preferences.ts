import { defaultAppIcon, isAppIconVariant } from '@adea-ai/app-ui/lib/app-icon'
import { isExecutionMode } from '@adea-ai/types/execution-mode'
import {
  agentNotificationChoices,
  normalizeNotificationPreferences,
} from '@adea-ai/types/notification-preferences'
import {
  DEFAULT_SANDBOX_HARNESSES,
  isSandboxHarnessId,
  isSandboxSource,
} from '@adea-ai/types/sandbox-preferences'

import { keepDamagedCopy } from './damaged-copy'
import {
  defaultWorkspacePreferences,
  type WorkspacePreferences,
  type WorkspacePreferencesChange,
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

/** The stored location; a folder saved before the location dropdown existed reads as custom. */
function worktreeLocationOf(candidate: {
  worktreeLocation?: unknown
  worktreeFolder?: unknown
}): Pick<WorkspacePreferences, 'worktreeLocation' | 'worktreeFolder'> {
  const folder =
    typeof candidate.worktreeFolder === 'string' &&
    /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/])/.test(candidate.worktreeFolder) &&
    candidate.worktreeFolder.length <= 4096
      ? candidate.worktreeFolder
      : ''
  const stored =
    candidate.worktreeLocation === 'project' ||
    candidate.worktreeLocation === 'home' ||
    candidate.worktreeLocation === 'custom'
      ? candidate.worktreeLocation
      : undefined
  const location = stored ?? (folder ? 'custom' : 'project')
  if (location !== 'custom') return { worktreeLocation: location, worktreeFolder: '' }
  return folder
    ? { worktreeLocation: 'custom', worktreeFolder: folder }
    : { worktreeLocation: 'project', worktreeFolder: '' }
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
    windowOpacity: isWindowOpacityChoice(candidate.windowOpacity)
      ? candidate.windowOpacity
      : 'system',
    windowTransparency: normalizeWindowTransparency(candidate.windowTransparency),
    windowGlass: normalizeWindowGlass(candidate.windowGlass),
    executionMode: isExecutionMode(candidate.executionMode) ? candidate.executionMode : null,
    resumeAfterLimitReset: candidate.resumeAfterLimitReset === true,
    ...(typeof candidate.desktopClientOnly === 'boolean'
      ? { desktopClientOnly: candidate.desktopClientOnly }
      : {}),
    ...(typeof candidate.roamRuntime === 'boolean' ? { roamRuntime: candidate.roamRuntime } : {}),
    ...(typeof candidate.roamTurns === 'boolean' ? { roamTurns: candidate.roamTurns } : {}),
    worktrees:
      candidate.worktrees === 'on' || candidate.worktrees === 'off' ? candidate.worktrees : 'auto',
    worktreeCopyEnv:
      typeof candidate.worktreeCopyEnv === 'boolean' ? candidate.worktreeCopyEnv : true,
    ...worktreeLocationOf(candidate),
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

/** A change on top of stored preferences: what it does not name stays, quiet hours and an agent's
 * switches included, so two windows never undo each other. */
export function changeWorkspacePreferences(
  stored: WorkspacePreferences,
  change: WorkspacePreferencesChange
): WorkspacePreferences {
  const agentNotifications = { ...stored.agentNotifications }
  for (const [agentId, switches] of Object.entries(change.agentNotifications ?? {}))
    agentNotifications[agentId] = { ...agentNotificationChoices(stored, agentId), ...switches }
  return {
    ...stored,
    ...change,
    quietHours: { ...stored.quietHours, ...change.quietHours },
    agentNotifications,
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

export function createBrowserSettingsProvider(
  storage?: Pick<Storage, 'getItem' | 'setItem'>
): WorkspaceSettingsProvider {
  const key = 'adea:workspace-preferences:v1'
  const resolveStorage = () => storage ?? window.localStorage
  /** What is saved; text that does not read counts as nothing saved. */
  const parsed = (): unknown => {
    const raw = resolveStorage().getItem(key)
    try {
      return JSON.parse(raw ?? 'null')
    } catch {
      return undefined
    }
  }
  /** `changed` names what this save is about; without it, everything this version knows. */
  const write = (preferences: unknown, saved: unknown, changed?: readonly string[]) => {
    // Settings that do not read are kept aside: this save replaces every one of them.
    if (saved !== null && typeof saved !== 'object') keepDamagedCopy(resolveStorage(), key)
    const normalized = normalizeWorkspacePreferences(preferences)
    // A window still open on an older version keeps what a newer one saved: settings it does not
    // know, and choices it does not know among those it did not change.
    const chosen = changed
      ? Object.fromEntries(Object.entries(normalized).filter(([name]) => changed.includes(name)))
      : normalized
    resolveStorage().setItem(
      key,
      JSON.stringify({ ...normalized, ...(isRecord(saved) ? saved : {}), ...chosen })
    )
    return normalized
  }
  return Object.freeze({
    async load() {
      try {
        return normalizeWorkspacePreferences(parsed())
      } catch {
        return defaultWorkspacePreferences
      }
    },
    save: async (preferences) => write(preferences, parsed()),
    // On top of what is saved now, so a choice made in another window since stays.
    async update(patch) {
      const saved = parsed()
      return write(
        changeWorkspacePreferences(normalizeWorkspacePreferences(saved), patch),
        saved,
        Object.keys(patch)
      )
    },
  })
}
