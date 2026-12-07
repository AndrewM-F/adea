import type { LocalExecutionPreferences } from '@adea-ai/dev-view/machine-execution'

import type { WorkspaceSettingsProvider } from '../platform'

/**
 * This computer's execution preferences over the device's settings provider: the same values
 * Settings › Machines › Execution reads and writes, so a default chosen during setup is the one
 * Settings shows.
 */
export function settingsLocalExecution(
  settings: WorkspaceSettingsProvider
): LocalExecutionPreferences {
  return {
    async read() {
      const current = await settings.load()
      return { executionMode: current.executionMode, worktrees: current.worktrees }
    },
    async write(patch) {
      if (settings.update) return settings.update(patch)
      return settings.save({ ...(await settings.load()), ...patch })
    },
  }
}
