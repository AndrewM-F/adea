// The desktop's Dev view setup (adea#333-#335): the shared setup over this window's runtime, the
// device's settings provider and its theme. Loaded with the empty Dev view only.
import { useTheme } from '@adea-ai/app-framework/appearance-host'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import type { WorkspaceSettingsProvider } from '@adea-ai/workspace-ui/platform'
import {
  addProjectAdapter,
  DevOnboarding,
  settingsLocalExecution,
  type AppearanceModePort,
} from '@adea-ai/workspace-ui/dev-onboarding'
import { type JSX } from '@solidjs/web'

export function DevOnboardingEntry(props: {
  runtime: DevRuntimeService
  settings: WorkspaceSettingsProvider
  fallback: JSX.Element
  onAddProject: (machine?: string) => void
  openLink: (url: string) => void
}): JSX.Element {
  const appearance = useTheme()
  const theme: AppearanceModePort = {
    mode: () => appearance.selection().appearance,
    setMode: (mode) => appearance.update({ mode }),
  }
  return (
    <DevOnboarding
      runtime={props.runtime}
      local={settingsLocalExecution(props.settings)}
      firstProject={addProjectAdapter({ onAddProject: (machine) => props.onAddProject(machine) })}
      fallback={props.fallback}
      theme={theme}
      openLink={props.openLink}
    />
  )
}
