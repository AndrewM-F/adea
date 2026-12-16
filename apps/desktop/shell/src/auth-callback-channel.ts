// The native boundary for `adea://auth/callback` (docs/specs/desktop-auth.md
// "The callback"). Electrobun 2.0.5's main-process `app.on('open-url', ...)`
// hands the shell the URL the OS opened, for a running app (warm delivery,
// including the single-instance reopen) and a launch that carries the URL
// (cold start). The framework's open-url channel buffers anything delivered
// before the receiver is attached: the shell subscribes at the top of its entry
// and attaches the receiver once the command surface and gateway exist. Over-long
// URLs and pre-attach URLs beyond the bound are dropped, which is safe because
// duplicate deliveries of one attempt are refused as replay downstream.
import { createOpenUrlChannel } from '@adea-ai/app-framework/open-url-channel'
import { PROMPT_LINK_MAX_PAYLOAD } from '@adea-ai/types/prompt-link'

export type DesktopAuthCallbackOpenUrlApp = Parameters<typeof createOpenUrlChannel>[0]
export type DesktopAuthCallbackChannel = ReturnType<typeof createOpenUrlChannel>

/** Pre-attach callback URLs held: a burst is at most a few duplicates of one attempt. */
const DESKTOP_AUTH_CALLBACK_MAX_BUFFERED = 8
/**
 * The longest URL the channel accepts. A sign-in callback is well under 2 KiB; a prompt link
 * (adea#398) on the same scheme carries up to PROMPT_LINK_MAX_PAYLOAD characters of payload.
 */
const DESKTOP_AUTH_CALLBACK_MAX_URL_LENGTH = PROMPT_LINK_MAX_PAYLOAD + 64

/** Subscribe to Electrobun's `open-url` event for desktop sign-in callbacks. */
export function createDesktopAuthCallbackChannel(
  app: DesktopAuthCallbackOpenUrlApp
): DesktopAuthCallbackChannel {
  return createOpenUrlChannel(app, {
    maxBuffered: DESKTOP_AUTH_CALLBACK_MAX_BUFFERED,
    maxLength: DESKTOP_AUTH_CALLBACK_MAX_URL_LENGTH,
  })
}
