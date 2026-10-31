import { createSignal, Show } from 'solid-js'
import { render } from 'solid-js/web'

import { bindDesktopChatPresentation } from '../../src/lib/desktop-chat-presentation'

// This small harness tests the reporter hook's updates and cleanup. Production
// caller wiring is exercised separately by WorkspaceNavigation's mounted
// browser regression.
function PresentationSurface(props: Readonly<{ runtimeSessionId: () => string | undefined }>) {
  bindDesktopChatPresentation(props.runtimeSessionId)
  return null
}

const calls: Array<{ command: string; sessionId: string | null }> = []
window.__adeaDesktop = {
  invoke: async (command, args) => {
    calls.push({
      command,
      sessionId: typeof args?.focusedSessionId === 'string' ? args.focusedSessionId : null,
    })
    return null
  },
  listen: async () => () => undefined,
}

const [devMounted, setDevMounted] = createSignal(true)
const [devSessionId, setDevSessionId] = createSignal<string | undefined>('dev-1')
const root = document.getElementById('harness-root')
if (!root) throw new Error('presentation harness root missing')

render(
  () => (
    <Show when={devMounted()}>
      <PresentationSurface runtimeSessionId={() => devSessionId()} />
    </Show>
  ),
  root
)

window.desktopChatPresentationHarness = {
  setSession: setDevSessionId,
  unmountDev: () => setDevMounted(false),
  report: () => [...calls],
}

declare global {
  interface Window {
    desktopChatPresentationHarness: {
      setSession(runtimeSessionId: string | undefined): void
      unmountDev(): void
      report(): Array<{ command: string; sessionId: string | null }>
    }
  }
}
