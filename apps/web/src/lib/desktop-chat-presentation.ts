import { createEffect, onCleanup } from 'solid-js'
import { invoke, isDesktopRuntime } from './desktop-bridge'

/**
 * Serializes the authenticated presentation-only hint for the Dev session on
 * screen, whether it shows as a terminal or a chat. Each change is sent once,
 * in order; a failed send lets a later change retry.
 */
export function createChatPresentationReporter(
  send: (focusedSessionId: string | undefined) => void | Promise<void>
) {
  let hasLastRequest = false
  let lastRequested: string | undefined
  let pending = Promise.resolve()

  return {
    setSession(focusedSessionId: string | undefined): Promise<void> {
      if (hasLastRequest && focusedSessionId === lastRequested) return pending
      hasLastRequest = true
      lastRequested = focusedSessionId
      pending = pending
        .then(() => send(focusedSessionId))
        .then(() => undefined)
        .catch(() => {
          // The hint is optional. A later change can retry, and failure must
          // never interrupt the Dev surface.
          if (lastRequested === focusedSessionId) hasLastRequest = false
        })
      return pending
    },
  }
}

const desktopChatPresentation = createChatPresentationReporter((focusedSessionId) => {
  if (!isDesktopRuntime()) return
  return invoke(
    'desktop_chat_presentation',
    focusedSessionId === undefined ? {} : { focusedSessionId }
  ).then(() => undefined)
})

/** Bind the mounted Dev surface to the presentation hint and clear it on disposal. */
export function bindDesktopChatPresentation(runtimeSessionId: () => string | undefined): void {
  createEffect(runtimeSessionId, (sessionId) => {
    void desktopChatPresentation.setSession(sessionId)
  })
  onCleanup(() => void desktopChatPresentation.setSession(undefined))
}
