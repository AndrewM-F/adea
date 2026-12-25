import { SoundProvider } from '@adea-ai/audio'
import { AgentHqQueryProvider } from '@adea-ai/data/provider'
import { ThemeProvider } from '@adea-ai/app-framework/appearance-host'
import { hqSceneFromSearchParams } from '@adea-ai/app-core'
import { configurableCharacterId, readSceneStartPosition } from '@adea-ai/spatial'
import { installTooltipStyle } from '@adea-ai/workspace-ui/tooltip-style'
import { onCleanup } from 'solid-js'
import { WorkspaceEntry } from '../components/workspace-entry'
import { isDesktopRuntime } from '../lib/desktop-bridge'
import { THEME_STYLESHEETS } from '../lib/theme-stylesheets'
import { parseWorkspaceSearch } from './search-codec.ts'
import { workspaceSelection } from './workspace-selection.ts'

/**
 * Mounted only inside ClientOnly. Search state is owned by the Start router
 * (see `search-codec.ts`); this browser-only subtree reads the initial
 * selection once and provides the app-level providers.
 * Auth documents are served by the same Start host at /auth/*.
 */
export default function WorkspaceMount() {
  // Appearance › Global › Tooltips: the saved style on this window's root, kept current.
  onCleanup(installTooltipStyle())
  const params = parseWorkspaceSearch(window.location.search)
  const selection = workspaceSelection(params)
  const initial = {
    ...selection,
    virtualProps: {
      initialScene: hqSceneFromSearchParams(params),
      // The address's own character is read live, so it does not outlast the workspace it is for.
      initialCharacter: configurableCharacterId,
      startPosition: readSceneStartPosition(params.spawn),
      cameraViewMode: selection.cameraViewMode,
    },
  }
  return (
    <ThemeProvider {...THEME_STYLESHEETS}>
      <AgentHqQueryProvider worksOffline={isDesktopRuntime()}>
        <SoundProvider>
          <WorkspaceEntry
            virtual={initial.virtual}
            virtualProps={initial.virtualProps}
            characterDesigner={initial.characterDesigner}
            roomDesigner={initial.roomDesigner}
          />
        </SoundProvider>
      </AgentHqQueryProvider>
    </ThemeProvider>
  )
}
