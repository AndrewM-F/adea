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

  const report = (focusedSessionId: string | undefined): Promise<void> => {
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
  }

  const resend = () => {
    if (hasLastRequest) void report(lastRequested)
  }

  return {
    setSession: (focusedSessionId: string | undefined): Promise<void> =>
      hasLastRequest && focusedSessionId === lastRequested ? pending : report(focusedSessionId),
    /**
     * Sends the session again each time `page` is focused: the shell keeps one hint for every
     * window, so another window's session would otherwise stand for this one.
     */
    resendOnFocus(page: EventTarget): () => void {
      page.addEventListener('focus', resend)
      return () => page.removeEventListener('focus', resend)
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

const desktopConversation = createChatPresentationReporter((channelId) => {
  if (!isDesktopRuntime()) return
  return invoke(
    'desktop_conversation_presentation',
    channelId === undefined ? {} : { channelId }
  ).then(() => undefined)
})

/** Tells the shell which Agent conversation is on screen, so its questions count as seen. */
export function reportConversationShown(channelId: string | undefined): void {
  void desktopConversation.setSession(channelId)
}

/** Bind the mounted Dev surface to the presentation hint and clear it on disposal. */
export function bindDesktopChatPresentation(runtimeSessionId: () => string | undefined): void {
  createEffect(runtimeSessionId, (sessionId) => {
    void desktopChatPresentation.setSession(sessionId)
  })
  const stop =
    typeof window === 'undefined' ? undefined : desktopChatPresentation.resendOnFocus(window)
  onCleanup(() => {
    stop?.()
    void desktopChatPresentation.setSession(undefined)
  })
}
