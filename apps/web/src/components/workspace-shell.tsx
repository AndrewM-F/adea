import { createEffect, createSignal, Show } from 'solid-js'
import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import type { HqSceneId } from '@adea-ai/app-core'
import { workspaceStore } from '@adea-ai/state'
import { hqHomeManifest, hqWorkManifest, type SceneStartPosition } from '@adea-ai/spatial'
// Subpath imports keep this chunk's static graph shallow: the package barrel
// re-exports the dialogs and the conventional shell, which would otherwise be
// preloaded with the virtual scene.
import { VirtualRoomControls } from '@adea-ai/workspace-ui/virtual-room-controls'
import { ViewActiveProvider } from '@adea-ai/workspace-ui/view-active'
import {
  sceneMapProfiler,
  VirtualSceneMap,
  type VirtualWireScene,
} from '@adea-ai/workspace-ui/virtual-scene-map'
import { HostedSimEntry } from './hosted-sim-entry'
import type { WorkspaceNavHost } from '@adea-ai/workspace-ui/conventional-workspace-shell'
import type { WorkspacePlatformServices } from '@adea-ai/workspace-ui/platform'
import type { WorkspaceView } from '@adea-ai/workspace-ui/workspace-view-toggle'

const sceneOptions = [
  {
    id: 'home' as const,
    label: 'Home',
    manifest: hqHomeManifest,
  },
  {
    id: 'work' as const,
    label: 'Work',
    manifest: hqWorkManifest,
  },
] as const

/**
 * How long the hosted Agent Sim frame stays loaded behind another view. The frame is a whole
 * WebGL engine (JS heap, textures, its own frame process where the webview splits origins), and
 * `content-visibility` only stops it painting, so a sim left behind Agent or Dev view kept all of
 * it for the rest of the session. A quick look away still returns to the running scene; after
 * this it is released and relaunches when Virtual view shows again.
 */
const HIDDEN_SIM_RELEASE_MS = 2 * 60_000

const sceneById = Object.fromEntries(sceneOptions.map((option) => [option.id, option])) as Record<
  HqSceneId,
  (typeof sceneOptions)[number]
>

export type WorkspaceShellProps = {
  apiClient?: AgentHqApiClient
  restoreFocusRef?: () => HTMLElement | undefined
  initialScene: HqSceneId
  initialCharacter: string
  startPosition?: SceneStartPosition
  cameraViewMode?: 'perspective' | 'orthographic'
  onWorkspaceViewChange?: (view: WorkspaceView) => void
  onOpenRoomDesigner?: () => void
  workspaceView?: WorkspaceView
  services?: WorkspacePlatformServices
  /** The frame's workspace switching for the contextual sidebar's accordion. */
  workspaceHost?: WorkspaceNavHost
  /**
   * False while the host keeps this view behind another one. Its sidebar, scene and map stay
   * mounted but do no work until it shows again.
   */
  showing?: boolean
  /** Starts sign-in, for the Agent Sim's signed-out notice. */
  onSignIn?: () => void
}

export function WorkspaceShell(props: WorkspaceShellProps) {
  const [fallbackApiClient] = createSignal(createApiClient())
  const apiClient = () => props.apiClient ?? fallbackApiClient()
  // The scene is a router fact (`?scene=`, reconciled to the active workspace
  // by WorkspaceNavigation); the shell renders the prop it is handed and never
  // mirrors it into the store.
  const sceneId = () => props.initialScene
  const scene = () => sceneById[sceneId()]

  const showing = () => props.showing !== false
  const [simLoaded, setSimLoaded] = createSignal(showing())
  createEffect(showing, (shown) => {
    if (shown) {
      setSimLoaded(true)
      return
    }
    const timer = setTimeout(() => setSimLoaded(false), HIDDEN_SIM_RELEASE_MS)
    return () => clearTimeout(timer)
  })

  // Each time the view shows, as when it mounted for every visit.
  createEffect(
    () => (showing() ? (props.cameraViewMode ?? 'orthographic') : undefined),
    (mode) => {
      if (mode) workspaceStore.getState().setCameraViewMode(mode)
    }
  )

  createEffect(
    () => (showing() ? scene().label : undefined),
    (label) => {
      if (label !== undefined) document.title = `ADEA | ${label}`
    }
  )

  // The map's scene, fed to the hosted Agent Sim engine over the bridge's scene channel.
  const [wireScene, setWireScene] = createSignal<VirtualWireScene | undefined>(undefined)

  // The map opens what it shows in Agent view, on the same conversation id the sidebar selects.
  const openConversation = (channelId: string) => {
    const store = workspaceStore.getState()
    store.setSelectedProjectId(null)
    store.setSelectedChannelId(channelId)
    store.setActiveSurface('conversation')
    props.onWorkspaceViewChange?.('agent')
  }
  const openAgents = () => {
    workspaceStore.getState().setActiveSurface('agents')
    props.onWorkspaceViewChange?.('agent')
  }

  return (
    <main class="workspace-shell workspace-shell--contextual">
      <ViewActiveProvider value={showing}>
        <VirtualRoomControls
          client={apiClient()}
          restoreFocusRef={props.restoreFocusRef}
          openAgent={() => props.onWorkspaceViewChange?.('agent')}
          workspaceHost={props.workspaceHost}
        />
        {/* Kept while hidden for a short while: the host skips rendering it (content-visibility),
            which throttles the sim frame, and the map holds still until it shows. The frame is
            released after HIDDEN_SIM_RELEASE_MS hidden. */}
        <div class="workspace-scene-viewport">
          <Show when={simLoaded()}>
            <HostedSimEntry
              client={apiClient()}
              character={props.initialCharacter}
              scene={sceneId()}
              workspaceScene={wireScene}
              {...(props.onSignIn ? { onSignIn: props.onSignIn } : {})}
            />
          </Show>
          <VirtualSceneMap
            client={apiClient()}
            onOpenConversation={openConversation}
            onOpenAgents={openAgents}
            onScene={setWireScene}
            profiler={sceneMapProfiler()}
          />
        </div>
      </ViewActiveProvider>
    </main>
  )
}
