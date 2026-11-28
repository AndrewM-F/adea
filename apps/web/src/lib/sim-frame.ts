import {
  canonicalBridgeOrigin,
  createCharacterSaveClient,
  parseHostMessage,
  parseHostSceneMessage,
  SIM_BRIDGE_CHANNEL,
  SIM_BRIDGE_VERSION,
  SIM_THEMES,
  type SimFrameMessage,
  type SimFrameSceneMessage,
  type SimHostMessage,
  type SimHostSceneMessage,
  type SimNavigateTarget,
  type SimTheme,
} from '@adea-ai/spatial/sim-bridge'

/** `scene` takes validated workspace scene messages; an engine without it refuses them. */
type Mount = { unmount(): void; scene?: { receive(message: SimHostSceneMessage): void } }
type Launch = Extract<SimHostMessage, { type: 'host.launch' }>['payload']

const REFUSED_SCENE_REASONS = new Set(['invalid', 'too_large', 'version_unsupported'] as const)

function sceneRevision(data: unknown): number | null {
  const payload = (data as { payload?: { revision?: unknown } } | null)?.payload
  const revision = payload && typeof payload === 'object' ? payload.revision : undefined
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0
    ? revision
    : null
}

/**
 * Applies the host's appearance to the frame document: the `.dark` class the design tokens key on
 * (the engine stylesheet and its HUD veil follow it), `data-theme`, and `color-scheme`, so form
 * controls, scrollbars and system colours match too.
 */
export function applySimFrameTheme(doc: Document, theme: SimTheme): void {
  const root = doc.documentElement
  root.classList.toggle('dark', theme === 'dark')
  root.dataset.theme = theme
  root.style.colorScheme = theme
}

/** The look before the host says: the fragment's hint, else the system preference, else light. */
function initialSimFrameTheme(win: Window, hint: string | null): SimTheme {
  const named = SIM_THEMES.find((theme) => theme === hint)
  if (named) return named
  try {
    return win.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

/** Hosted-frame lifecycle. Private engine bytes are loaded only after session exchange. */
export function startSimFrame(options: {
  window: Window
  parentOrigins: readonly string[]
  allowLoopbackHttp?: boolean
  exchange: (body: unknown, signal: AbortSignal) => Promise<boolean>
  mount: (
    launch: Launch,
    scene: 'home' | 'work',
    close: () => void,
    actions: {
      saveCharacter(character: string, request?: Readonly<{ revision?: number }>): Promise<boolean>
      navigate(target: SimNavigateTarget): void
      /** The engine's scene answers: ack, refusal and measurements. */
      scene(message: SimFrameSceneMessage): void
    }
  ) => Promise<Mount>
  /** Applies a theme to the frame. Defaults to `applySimFrameTheme` on the frame's document. */
  applyTheme?: (theme: SimTheme) => void
}) {
  const win = options.window
  const applyTheme =
    options.applyTheme ??
    ((theme: SimTheme) => win.document && applySimFrameTheme(win.document, theme))
  const fragment = new URLSearchParams(win.location.hash.slice(1))
  const parentOrigin = canonicalBridgeOrigin(fragment.get('parentOrigin'), options)
  const bridgeId = fragment.get('bridgeId') ?? ''
  if (
    !parentOrigin ||
    !options.parentOrigins.includes(parentOrigin) ||
    !/^[A-Za-z0-9_-]{16,64}$/.test(bridgeId) ||
    win.parent === win
  ) {
    return () => {}
  }
  // The fragment has no code or session, and is cleared once its context is captured.
  win.history.replaceState(null, '', win.location.pathname)
  // The first paint already matches the host; `host.theme` confirms it and follows every change.
  applyTheme(initialSimFrameTheme(win, fragment.get('theme')))
  let stopped = false
  let launched = false
  let handle: Mount | undefined
  const abort = new AbortController()
  const post = (message: SimFrameMessage) => {
    if (!stopped)
      win.parent.postMessage(
        { channel: SIM_BRIDGE_CHANNEL, version: SIM_BRIDGE_VERSION, bridgeId, ...message },
        parentOrigin
      )
  }
  const saves = createCharacterSaveClient({ post })
  let navigationId = 0
  const stop = () => {
    if (stopped) return
    stopped = true
    abort.abort()
    saves.dispose()
    handle?.unmount()
    win.removeEventListener('message', message)
    win.removeEventListener('pagehide', stop)
  }
  // Workspace scene messages (docs/specs/sim-bridge-scene.md) reach the engine only while it runs,
  // only after the scene validator, and a refusal that names a revision is answered once.
  const scene = (event: MessageEvent) => {
    if (stopped || !handle) return
    const context = { parentOrigin, parentWindow: win.parent, bridgeId }
    const parsed = parseHostSceneMessage(event, context)
    const refuse = (code: 'invalid' | 'too_large' | 'version_unsupported') => {
      const revision = sceneRevision(event.data)
      if (revision !== null) post({ type: 'frame.scene.nack', payload: { revision, code } })
    }
    if (!parsed.ok) {
      const ours =
        event.origin === parentOrigin &&
        event.source === win.parent &&
        (event.data as { bridgeId?: unknown }).bridgeId === bridgeId
      if (ours && REFUSED_SCENE_REASONS.has(parsed.reason as 'invalid'))
        refuse(parsed.reason as 'invalid')
      return
    }
    if (!handle.scene) {
      refuse('version_unsupported')
      return
    }
    handle.scene.receive(parsed.message)
  }
  const message = async (event: MessageEvent) => {
    const type = (event.data as { type?: unknown } | null)?.type
    if (typeof type === 'string' && type.startsWith('host.scene.')) {
      scene(event)
      return
    }
    const parsed = parseHostMessage(event, { parentOrigin, parentWindow: win.parent, bridgeId })
    if (!parsed.ok) return
    saves.receive(parsed.message)
    if (parsed.message.type === 'host.dispose') {
      stop()
      return
    }
    if (parsed.message.type === 'host.theme') {
      applyTheme(parsed.message.payload.theme)
      return
    }
    if (parsed.message.type !== 'host.launch') return
    if (launched || stopped) return
    launched = true
    const launch = parsed.message.payload
    if (Date.parse(launch.expiresAt) <= Date.now()) {
      post({ type: 'frame.error', payload: { code: 'launch_rejected' } })
      return
    }
    try {
      const accepted = await options.exchange(
        { schemaVersion: 1, code: launch.code, bridgeId },
        abort.signal
      )
      if (stopped) return
      if (!accepted) {
        post({ type: 'frame.error', payload: { code: 'launch_rejected' } })
        return
      }
      const mounted = await options.mount(
        launch,
        fragment.get('scene') === 'work' ? 'work' : 'home',
        () => post({ type: 'frame.close', payload: {} }),
        {
          saveCharacter: (character, request) =>
            saves.save(character, request?.revision === undefined ? undefined : request),
          navigate: (target) =>
            post({
              type: 'frame.navigate',
              payload: { target, requestId: `navigate${++navigationId}` },
            }),
          scene: post,
        }
      )
      if (stopped) {
        mounted.unmount()
        return
      }
      handle = mounted
      post({ type: 'frame.state', payload: { state: 'running' } })
    } catch {
      post({ type: 'frame.error', payload: { code: 'engine_failed' } })
    }
  }
  win.addEventListener('message', message)
  win.addEventListener('pagehide', stop)
  post({ type: 'frame.ready', payload: {} })
  return stop
}
