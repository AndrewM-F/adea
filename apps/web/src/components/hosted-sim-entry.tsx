import { createMemo, createResource, createSignal, Show, onCleanup, onMount } from 'solid-js'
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
import { Alert, AlertTitle, AlertDescription } from '@adea-ai/ui/components/ui/alert'
import { Button } from '@adea-ai/ui/components/ui/button'
import { HostedAgentSim, type HostedSimFrame } from '@adea-ai/workspace-ui/hosted-agent-sim'
import { useViewActive } from '@adea-ai/workspace-ui/view-active'
import { commitSimCharacter, navigateSimDesigner } from '../lib/sim-route'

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
}) {
  const [frameGeneration, setFrameGeneration] = createSignal(1)
  const [frameReloadFailed, setFrameReloadFailed] = createSignal(false)
  const [fallbackClient] = createSignal(createApiClient())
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
  // One launch per scene and per character it was shown with.
  const launch = createMemo(
    () => ({ scene: shownScene(), character: shownCharacter() }),
    undefined,
    {
      equals: (previous, next) =>
        previous?.scene === next.scene && previous?.character === next.character,
    }
  )
  const [isOnline, setIsOnline] = createSignal(
    typeof navigator === 'undefined' || navigator.onLine !== false
  )
  // Read through `.latest`: a re-check (back online, Try again) keeps the configuration shown
  // instead of suspending the boundary around the sim, which took the whole surface out. Only the
  // first read, with nothing to show, suspends.
  const [configuration, { refetch }] = createResource(
    () => isOnline() && client(),
    async (
      api
    ): Promise<{ frameOrigin: string | null; allowLoopbackHttp?: boolean; failed?: boolean }> => {
      try {
        return await api.simConfiguration()
      } catch {
        return { frameOrigin: null, allowLoopbackHttp: false, failed: true }
      }
    }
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
  onMount(() => {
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
    onCleanup(() => {
      observer.disconnect()
      for (const [element, loaded] of frames) element.removeEventListener('load', loaded)
    })
    window.addEventListener('online', online)
    window.addEventListener('offline', offline)
    onCleanup(() => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', offline)
    })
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
          <Alert variant="destructive">
            <AlertTitle>{notice()?.title}</AlertTitle>
            <AlertDescription>{notice()?.detail}</AlertDescription>
            <Show when={isOnline()}>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setFrameGeneration(1)
                  setFrameReloadFailed(false)
                  if (configuration.latest?.failed) void refetch()
                }}
              >
                Try again
              </Button>
            </Show>
          </Alert>
        }
      >
        <Show when={configuration.loading}>
          <p role="status">Checking Agent Sim…</p>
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
                    requestGrant={(request, signal) => client().requestSimLaunch(request, signal)}
                    onNavigate={({ target }) => navigateSimDesigner(window, target)}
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
