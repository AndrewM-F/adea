import { useAppHost } from '@adea-ai/app-sdk/host'
import { createEffect, createSignal, Show, type Component } from 'solid-js'
import { Dynamic } from '@solidjs/web'
import { createApiClient } from '@adea-ai/api-client'
import type { HqSceneId } from '@adea-ai/app-core'
import { workspaceStore } from '@adea-ai/state'
import { hqHomeManifest, hqWorkManifest } from '@adea-ai/spatial'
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

import type { VirtualSimProps, WorkspaceShellProps } from '../services'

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

/**
 * The Virtual app's main region: the rooms sidebar, the scene and its map. The props and the hosted
 * Agent Sim come from the host's `virtualWorkspace` service; while the app is hidden (kept behind
 * another view) its sidebar, scene and map stay mounted but do no work until it shows again.
 */
export function VirtualView() {
  const host = useAppHost()
  const service = () => host.services.virtualWorkspace
  return (
    <Show when={service()}>
      {(virtual) => (
        <WorkspaceShell {...virtual().shell} Sim={virtual().Sim} showing={host.active()} />
      )}
    </Show>
  )
}

function WorkspaceShell(
  props: WorkspaceShellProps & { Sim: Component<VirtualSimProps>; showing: boolean }
) {
  const [fallbackApiClient] = createSignal(createApiClient())
  const apiClient = () => props.apiClient ?? fallbackApiClient()
  // The scene is a router fact (`?scene=`, reconciled to the active workspace
  // by WorkspaceNavigation); the shell renders the prop it is handed and never
  // mirrors it into the store.
  const sceneId = () => props.initialScene
  const scene = () => sceneById[sceneId()]

  const showing = () => props.showing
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
  // `ownedWrite`: the map clears it from its own cleanup. Refusing that write stopped the whole
  // window from closing one workspace and opening the next.
  const [wireScene, setWireScene] = createSignal<VirtualWireScene | undefined>(undefined, {
    ownedWrite: true,
  })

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
            <Dynamic
              component={props.Sim}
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
