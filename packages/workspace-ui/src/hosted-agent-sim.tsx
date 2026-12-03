import { createEffect, createMemo, createSignal, onSettled, Show, untrack } from 'solid-js'

import { LoadingIndicator } from '@adea-ai/app-ui/components/loading-indicator'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LogIn, TriangleAlert } from '@lucide/solid'
import {
  createOriginAllowlist,
  createSimSceneFeed,
  postSceneToFrame,
  type SimLaunchRequest,
  type SimPlatform,
  type SimSceneEntity,
  type SimSceneFeed,
  type SimScenePerf,
  type SimSurface,
  type SimTheme,
} from '@adea-ai/spatial/sim-bridge'
import {
  createHostedSimController,
  type HostedSimController,
  type HostedSimFrame,
  type HostedSimNavigateRequest,
  type HostedSimSaveRequest,
  type HostedSimSnapshot,
} from './hosted-agent-sim-controller'

export type {
  HostedSimFrame,
  HostedSimNavigateRequest,
  HostedSimSaveRequest,
  HostedSimSnapshot,
} from './hosted-agent-sim-controller'
export { createHostedSimController } from './hosted-agent-sim-controller'

/** How the signed-out notice names the surface it stands in for. */
const SIGN_IN_TITLE: Record<SimSurface, string> = {
  hq: 'Sign in to use HQ',
  'room-designer': 'Sign in to use the room designer',
  'character-designer': 'Sign in to use the character designer',
}

/** The host document's resolved appearance: the app marks dark mode with `.dark` on the root. */
export function documentSimTheme(doc: Document | undefined = globalThis.document): SimTheme {
  return doc?.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

/** Calls `onChange` with the root's appearance whenever its class changes; returns a stop. */
export function observeDocumentSimTheme(
  onChange: (theme: SimTheme) => void,
  doc: Document | undefined = globalThis.document
): () => void {
  const root = doc?.documentElement
  if (!root || typeof MutationObserver === 'undefined') return () => {}
  let last = documentSimTheme(doc)
  const observer = new MutationObserver(() => {
    const next = documentSimTheme(doc)
    if (next === last) return
    last = next
    onChange(next)
  })
  observer.observe(root, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

/**
 * A hosted Agent Sim surface in an iframe. It renders nothing of the sim itself: the frame's
 * origin, how Adea asks for a launch, and the frame's address all come from the caller, so a
 * deployment without them shows the truthful "not set up" notice and makes no request.
 *
 * Chat and Dev never read this component's state, so a failed or offline sim cannot affect them.
 */
export function HostedAgentSim(props: {
  /** The sim origin to embed. Absent or invalid shows "not set up" and requests nothing. */
  frameOrigin: string | null | undefined
  allowLoopbackHttp?: boolean
  workspaceId: string
  surface: SimSurface
  platform: SimPlatform
  /** Sent with the next `host.launch`; changing it does not relaunch a running frame. */
  character?: string
  requestGrant(request: SimLaunchRequest, signal: AbortSignal): Promise<unknown>
  /**
   * The frame's address. The caller decides how the sim learns its bridge id and the embedding
   * origin (for example through the URL fragment); nothing is assumed here.
   */
  frameUrl(frame: HostedSimFrame): string
  /**
   * The frame asks to open the room or character designer. The caller changes `surface` so the
   * launch is issued again with a fresh grant; the component never reuses a grant across surfaces.
   */
  onNavigate?(request: HostedSimNavigateRequest): void
  /** The frame asks to save a character. Resolve `true` only after the app has committed it. */
  onCharacterSave?(character: string, request: HostedSimSaveRequest): Promise<boolean> | boolean
  /**
   * The workspace scene to feed the running engine over the scene channel
   * (docs/specs/sim-bridge-scene.md). Sent only to a frame that reported running, for this
   * workspace; absent sends nothing.
   */
  scene?: () => Readonly<{ workspaceId: string; entities: readonly SimSceneEntity[] }> | undefined
  /** The engine's scene measurement (#27), as validated off the bridge. */
  onScenePerf?(perf: SimScenePerf): void
  /** Starts sign-in; with it, the signed-out notice offers a Sign in action. */
  onSignIn?(): void
  /**
   * The appearance to hand the frame. Absent sends nothing. The frame hears it when it is ready
   * and again on every change; it is never part of the launch configuration, so a theme change
   * does not relaunch the frame. A caller that follows the host document passes
   * `documentSimTheme()`, as `HostedSimEntry` does.
   */
  theme?: SimTheme
  class?: string
}) {
  const [snapshot, setSnapshot] = createSignal<HostedSimSnapshot | null>(null)
  /** The launch ended because nobody is signed in: the notice offers Sign in. */
  const signedOut = () => {
    const state = snapshot()?.state
    return state?.phase === 'unavailable' && state.reason === 'unauthenticated'
  }
  let frameElement: HTMLIFrameElement | undefined
  let controller: HostedSimController | undefined
  let frameUrl: ((frame: HostedSimFrame) => string) | undefined
  let sceneFeed: SimSceneFeed | undefined

  // One launch per configuration. Everything the launch is about (origin, workspace, surface,
  // platform) is read here, and a change disposes the running launch and starts a new one, so the
  // grant, the frame's address and the controller always belong to the same attempt. The character
  // is not part of the configuration: it is read when the launch is posted, so committing a save
  // changes what the next launch carries without disposing the frame that asked for the save.
  // `requestGrant`, `frameUrl`, `onNavigate` and `onCharacterSave` are bound when the launch is
  // created and are not tracked: change the configuration to launch again. A configuration that
  // arrives later starts the launch then.
  const launchConfiguration = createMemo(
    () => ({
      frameOrigin: props.frameOrigin,
      allowLoopbackHttp: props.allowLoopbackHttp,
      workspaceId: props.workspaceId,
      surface: props.surface,
      platform: props.platform,
    }),
    {
      equals: (previous, next) =>
        previous?.frameOrigin === next.frameOrigin &&
        previous?.allowLoopbackHttp === next.allowLoopbackHttp &&
        previous?.workspaceId === next.workspaceId &&
        previous?.surface === next.surface &&
        previous?.platform === next.platform,
    }
  )
  createEffect(launchConfiguration, (config) => {
    const { requestGrant, onNavigate, onCharacterSave } = props
    const instance = createHostedSimController({
      ...config,
      theme: untrack(() => props.theme),
      // Read when the launch is posted, not tracked: a saved character must not relaunch the
      // frame that is waiting for its acknowledgement.
      character: () => props.character,
      requestGrant: (request, signal) => requestGrant(request, signal),
      onNavigate: onNavigate && ((request) => onNavigate(request)),
      onCharacterSave: onCharacterSave && ((value, request) => onCharacterSave(value, request)),
      isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
      frameWindow: () => frameElement?.contentWindow ?? null,
      onChange: (next) => {
        if (controller === instance) setSnapshot(next)
      },
      onSceneMessage: (message) => {
        if (controller === instance) sceneFeed?.receive(message)
      },
    })
    controller = instance
    frameUrl = props.frameUrl
    instance.start()
    return () => {
      controller?.dispose()
      controller = undefined
      frameUrl = undefined
      setSnapshot(null)
    }
  })

  // One scene feed per running frame: a new attempt, a navigation or a workspace change starts
  // again from a full snapshot, so the engine never applies a diff against another frame's state.
  const runningFrame = createMemo(
    () => {
      const current = snapshot()
      return current?.state.phase === 'running' ? current.frame : null
    },
    { equals: (a, b) => a?.bridgeId === b?.bridgeId && a?.origin === b?.origin }
  )
  // The workspace the running feed was started for; scenes from another workspace are not sent.
  let sceneFeedWorkspaceId: string | undefined
  createEffect(
    () => ({
      frame: runningFrame(),
      workspaceId: props.workspaceId,
      hasScene: Boolean(props.scene),
    }),
    ({ frame, workspaceId, hasScene }) => {
      if (!frame || !hasScene) return
      const allowLoopbackHttp = props.allowLoopbackHttp === true
      const origins = createOriginAllowlist([frame.origin], { allowLoopbackHttp })
      const feed = createSimSceneFeed({
        workspaceId,
        send: (message) => {
          const target = frameElement?.contentWindow
          if (!target) throw new Error('Agent Sim frame is gone')
          postSceneToFrame(target, frame.origin, origins, frame.bridgeId, message)
        },
        onPerf: (perf) => props.onScenePerf?.(perf),
      })
      sceneFeed = feed
      sceneFeedWorkspaceId = workspaceId
      return () => {
        feed.dispose()
        if (sceneFeed === feed) sceneFeed = undefined
      }
    }
  )
  // After the feed above, so a new feed gets the current scene in the same pass.
  createEffect(
    () => {
      void runningFrame()
      void props.workspaceId
      return props.scene?.()
    },
    (scene) => {
      if (sceneFeed && scene && scene.workspaceId === sceneFeedWorkspaceId)
        sceneFeed.update(scene.entities)
    }
  )

  // A theme change reaches the running frame without a relaunch.
  createEffect(
    () => props.theme,
    (next) => {
      if (next) controller?.setTheme(next)
    }
  )

  const onMessage = (event: MessageEvent) =>
    controller?.handleMessage({ origin: event.origin, source: event.source, data: event.data })
  const onOffline = () => controller?.setOffline()
  const onOnline = () => controller?.setOnline()

  onSettled(() => {
    // nosemgrep: javascript.browser.security.insufficient-postmessage-origin-validation.insufficient-postmessage-origin-validation - test harness page or a handler that passes origin to the allowlist check
    window.addEventListener('message', onMessage)
    window.addEventListener('offline', onOffline)
    window.addEventListener('online', onOnline)
    return () => {
      window.removeEventListener('message', onMessage)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('online', onOnline)
    }
  })

  return (
    <div class={props.class} data-agent-sim-hosted>
      {/* Keyed: every attempt's frame is a new element, so a navigated frame never inherits the
          previous attempt's window or message history. */}
      <Show when={snapshot()?.frame} keyed>
        {(frame) => {
          // The address is evaluated once for this attempt's frame and kept. Signals the callback
          // reads are not tracked, so nothing the caller changes can navigate a running frame; a
          // new address needs a new launch (a configuration change).
          const src = untrack(() => frameUrl?.(frame))
          return (
            <iframe
              ref={(element) => (frameElement = element)}
              src={src}
              title="Agent Sim"
              // The frame is a different origin; scripts and its own origin are all it gets.
              sandbox="allow-scripts allow-same-origin"
              referrerpolicy="no-referrer"
              class="size-full border-0"
              data-agent-sim-active={snapshot()?.state.phase === 'running' ? 'true' : undefined}
            />
          )
        }}
      </Show>
      <Show when={snapshot()?.starting}>
        <LoadingIndicator label="Starting Agent Sim" />
      </Show>
      {/* While starting, the status line above is the whole story; the notice is for end states.
          Without a frame the notice is the whole view, so it sits centered with room around it
          rather than as a bar across the top. */}
      <Show when={snapshot()?.starting ? null : snapshot()?.notice}>
        {(notice) => {
          return (
            <div class="flex size-full items-center justify-center p-6" data-agent-sim-notice="">
              <EmptyState
                class="max-w-md"
                announceAs={notice().tone === 'error' && !signedOut() ? 'alert' : 'status'}
                icon={signedOut() ? <LogIn /> : <TriangleAlert />}
                title={signedOut() ? SIGN_IN_TITLE[props.surface] : notice().title}
                detail={signedOut() ? 'Agent Sim needs your ADEA account.' : notice().detail}
                {...(signedOut() && props.onSignIn
                  ? { action: () => props.onSignIn?.(), actionLabel: 'Sign in' }
                  : notice().retryable
                    ? { action: () => controller?.start(), actionLabel: 'Try again' }
                    : {})}
              />
            </div>
          )
        }}
      </Show>
    </div>
  )
}
