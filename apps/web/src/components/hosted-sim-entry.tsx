import { createAsyncResource } from '@adea-ai/state/async-resource'
import { createEffect, createMemo, createSignal, Show, onCleanup, onSettled } from 'solid-js'
import { createApiClient, type AgentHqApiClient } from '@adea-ai/api-client'
import { useWorkspaceState } from '@adea-ai/state'
import {
  canonicalBridgeOrigin,
  createOriginAllowlist,
  parseFrameMessage,
  describeSimAvailability,
  type SimSceneEntity,
  type SimSurface,
} from '@adea-ai/spatial/sim-bridge'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { TriangleAlert } from '@lucide/solid'
import {
  documentSimTheme,
  HostedAgentSim,
  observeDocumentSimTheme,
  type HostedSimFrame,
} from '@adea-ai/workspace-ui/hosted-agent-sim'
import { useViewActive } from '@adea-ai/workspace-ui/view-active'
import { commitSimCharacter, navigateSimDesigner } from '../lib/sim-route'

/** The sim settings first read from one client, kept while the app runs. */
type SimConfiguration = {
  frameOrigin: string | null
  allowLoopbackHttp?: boolean
  failed?: boolean
}
type SimConfigurationCache =
  | { settled: false; pending: Promise<SimConfiguration> }
  | { settled: true; value: SimConfiguration }
const simConfigurations = new WeakMap<object, SimConfigurationCache>()

async function readSimConfiguration(api: AgentHqApiClient): Promise<SimConfiguration> {
  try {
    return await api.simConfiguration()
  } catch {
    return { frameOrigin: null, allowLoopbackHttp: false, failed: true }
  }
}

function configurationFor(api: AgentHqApiClient): SimConfiguration | undefined {
  const cached = simConfigurations.get(api)
  if (cached?.settled) return cached.value
  if (cached) return undefined
  simConfigurations.set(api, {
    settled: false,
    pending: readSimConfiguration(api).then((value) => {
      simConfigurations.set(api, { settled: true, value })
      return value
    }),
  })
  return undefined
}

/** App wiring only: Chat and Dev do not subscribe to this optional surface. */
export function HostedSimEntry(props: {
  client?: AgentHqApiClient
  scene?: 'home' | 'work'
  surface?: SimSurface
  character?: string
  onClose?: () => void
  /** The workspace map's scene, fed to the running engine (docs/specs/sim-bridge-scene.md). */
  workspaceScene?: () =>
    | Readonly<{ workspaceId: string; entities: readonly SimSceneEntity[] }>
    | undefined
  /** Starts sign-in; with it, the signed-out notice offers a Sign in action. */
  onSignIn?: () => void
}) {
  const [frameGeneration, setFrameGeneration] = createSignal(1)
  const [frameReloadFailed, setFrameReloadFailed] = createSignal(false)
  const [fallbackClient] = createSignal(createApiClient())
  const [simTheme, setSimTheme] = createSignal(documentSimTheme())
  const client = () => props.client ?? fallbackClient()
  // A sim kept behind another view holds what it launched with: a workspace, scene or character
  // chosen meanwhile relaunches it when the view shows again, not while it is hidden. A character
  // saved while it shows is read by the next launch and never relaunches the frame that saved it.
  const viewActive = useViewActive()
  const whileShown = <T,>(read: () => T) =>
    createMemo<T>((previous) => (viewActive() || previous === undefined ? read() : previous))
  const workspaceId = whileShown(useWorkspaceState((state) => state.selectedWorkspaceId))
  let wasActive = false
  const shownCharacter = createMemo<string | undefined>((previous) => {
    const shown = viewActive()
    const next = shown && !wasActive ? props.character : previous
    wasActive = shown
    return next
  })
  const shownScene = whileShown(() => props.scene ?? 'home')
  const [designerReturn, setDesignerReturn] = createSignal(0)
  let closedForDesigner = false
  createEffect(viewActive, (active) => {
    if (active || !closedForDesigner) return
    closedForDesigner = false
    // The controller disposed the frame before opening the designer. Keep the key
    // stable while HQ is hidden and start a fresh attempt when HQ shows again.
    setDesignerReturn((attempt) => attempt + 1)
  })
  const shownDesignerReturn = whileShown(designerReturn)
  const launch = createMemo(
    () => ({
      scene: shownScene(),
      character: shownCharacter(),
      designerReturn: shownDesignerReturn(),
    }),
    {
      equals: (previous, next) =>
        previous?.scene === next.scene &&
        previous?.character === next.character &&
        previous?.designerReturn === next.designerReturn,
    }
  )
  const [isOnline, setIsOnline] = createSignal(
    typeof navigator === 'undefined' || navigator.onLine !== false
  )
  // Read through `.latest`: a re-check (back online, Try again) keeps the configuration shown
  // instead of suspending the boundary around the sim, which took the whole surface out. Only the
  // first read, with nothing to show, suspends.
  let configurationReads = 0
  const initialConfiguration = configurationFor(client())
  const [configuration, { refetch }] = createAsyncResource(
    () => isOnline() && client(),
    async (api) => {
      configurationReads += 1
      if (configurationReads === 1) {
        const cached = simConfigurations.get(api)
        if (cached?.settled) return cached.value
        if (cached) return cached.pending
      }
      const value = await readSimConfiguration(api)
      simConfigurations.set(api, { settled: true, value })
      return value
    },
    { eager: true, ...(initialConfiguration ? { initialValue: initialConfiguration } : {}) }
  )
  const origin = () =>
    canonicalBridgeOrigin(configuration.latest?.frameOrigin, {
      allowLoopbackHttp: configuration.latest?.allowLoopbackHttp === true,
    })
  let container: HTMLDivElement | undefined
  let frame: HostedSimFrame | undefined
  const online = () => {
    setIsOnline(true)
  }
  const offline = () => {
    setIsOnline(false)
  }
  const notice = () =>
    !isOnline()
      ? describeSimAvailability({ phase: 'offline', attempt: 0 })
      : configuration.latest?.failed || frameReloadFailed()
        ? describeSimAvailability({
            phase: 'unavailable',
            reason: 'service_unavailable',
            attempt: 0,
          })
        : null
  const message = (event: MessageEvent) => {
    const active = frame
    const source = container?.querySelector('iframe')?.contentWindow
    if (!active || !source) return
    const result = parseFrameMessage(event, {
      origins: createOriginAllowlist([active.origin], {
        allowLoopbackHttp: configuration.latest?.allowLoopbackHttp === true,
      }),
      frameWindow: source,
      bridgeId: active.bridgeId,
    })
    if (result.ok && result.message.type === 'frame.close') props.onClose?.()
  }
  // Register before rendering the child: its close handler synchronously removes
  // the iframe, so the app must authenticate this event against the live window first.
  if (typeof window !== 'undefined') {
    window.addEventListener('message', message, { capture: true })
    onCleanup(() => window.removeEventListener('message', message, { capture: true }))
  }
  onSettled(() => {
    // Moving a live iframe destroys its browsing context in Chromium. The
    // controller intentionally refuses ready replays, so replace the component
    // and obtain a fresh grant instead of replaying a consumed launch code.
    const frames = new Map<HTMLIFrameElement, () => void>()
    const loadCounts = new WeakMap<HTMLIFrameElement, number>()
    const watchFrames = () => {
      for (const [element, loaded] of frames) {
        if (container?.contains(element)) continue
        element.removeEventListener('load', loaded)
        frames.delete(element)
      }
      for (const element of container?.querySelectorAll('iframe') ?? []) {
        if (frames.has(element)) continue
        const loaded = () => {
          const loads = (loadCounts.get(element) ?? 0) + 1
          loadCounts.set(element, loads)
          if (loads < 2 || !container?.contains(element)) return
          if (frameGeneration() === 1) setFrameGeneration(2)
          else setFrameReloadFailed(true)
        }
        frames.set(element, loaded)
        element.addEventListener('load', loaded)
      }
    }
    const observer = new MutationObserver(watchFrames)
    if (container) observer.observe(container, { childList: true, subtree: true })
    watchFrames()
    const stopTheme = observeDocumentSimTheme(setSimTheme)
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    return () => {
      observer.disconnect()
      stopTheme()
      for (const [element, loaded] of frames) element.removeEventListener('load', loaded)
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
    }
  })
  return (
    <div
      ref={(element) => {
        container = element
      }}
      class="size-full"
    >
      <Show
        when={!notice()}
        fallback={
          // Nothing else shows without the sim, so the notice is centered with room around it
          // instead of a bar across the top of the view.
          <div class="flex size-full items-center justify-center p-6" data-agent-sim-notice="">
            <EmptyState
              class="max-w-md"
              announceAs="alert"
              icon={<TriangleAlert />}
              title={notice()?.title ?? ''}
              detail={notice()?.detail ?? ''}
              {...(isOnline()
                ? {
                    action: () => {
                      setFrameGeneration(1)
                      setFrameReloadFailed(false)
                      if (configuration.latest?.failed) void refetch()
                    },
                    actionLabel: 'Try again',
                  }
                : {})}
            />
          </div>
        }
      >
        <Show when={configuration.loading}>
          <LoadingBar label="Checking Agent Sim" />
        </Show>
        <Show when={configuration.latest}>
          <Show when={frameGeneration()} keyed>
            {(_generation) => (
              <Show when={launch()} keyed>
                {({ scene }) => (
                  <HostedAgentSim
                    frameOrigin={origin()}
                    allowLoopbackHttp={configuration.latest?.allowLoopbackHttp === true}
                    workspaceId={workspaceId() ?? ''}
                    surface={props.surface ?? 'hq'}
                    platform={
                      typeof window !== 'undefined' && '__adeaDesktop' in window ? 'desktop' : 'web'
                    }
                    character={props.character}
                    scene={props.workspaceScene}
                    theme={simTheme()}
                    {...(props.onSignIn ? { onSignIn: props.onSignIn } : {})}
                    requestGrant={(request, signal) => client().requestSimLaunch(request, signal)}
                    onNavigate={({ target }) => {
                      closedForDesigner = true
                      navigateSimDesigner(window, target)
                    }}
                    onCharacterSave={(character, request) =>
                      commitSimCharacter(window, character, request, {
                        workspaceId: workspaceId() ?? '',
                        surface: props.surface ?? 'hq',
                        bridgeId: frame?.bridgeId,
                      })
                    }
                    frameUrl={(next) => {
                      frame = next
                      const url = new URL('/frame', next.origin)
                      // Non-secret mount context stays in the fragment, outside request/referrer logs.
                      url.hash = new URLSearchParams({
                        parentOrigin: window.location.origin,
                        bridgeId: next.bridgeId,
                        scene,
                        // A first-paint hint only; `host.theme` follows every change.
                        theme: simTheme(),
                      }).toString()
                      return url.toString()
                    }}
                    class="size-full"
                  />
                )}
              </Show>
            )}
          </Show>
        </Show>
      </Show>
    </div>
  )
}
