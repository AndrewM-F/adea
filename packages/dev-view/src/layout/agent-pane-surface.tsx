/*
 * The agent pane's content: the session's agent as its CLI (the terminal the harness runs in) or
 * as chat. Chat is drawn over the terminal inside this one pane, so the other panes stay beside
 * it and the pane splits, tiles, floats and zooms like any terminal. The terminal is covered, not
 * unmounted or resized: it keeps its size, stream and scrollback, so the PTY never sees a resize
 * and switching back to the CLI is instant.
 */
import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

export function AgentPaneSurface<Target>(props: {
  /** The session chat shows for, while this pane shows chat; undefined shows the terminal. */
  chat: Target | undefined
  renderChat(target: Target): JSX.Element
  contributions?: JSX.Element
  children: JSX.Element
}) {
  return (
    <div class="dev-agent-pane" data-agent-surface={props.chat !== undefined ? 'chat' : 'terminal'}>
      <Show when={props.chat} keyed>
        {(target) => (
          <div class="dev-center-chat" data-dev-center-chat="">
            {props.renderChat(target)}
          </div>
        )}
      </Show>
      <div
        class="dev-agent-pane__terminal"
        data-covered={props.chat !== undefined ? '' : undefined}
        inert={props.chat !== undefined || undefined}
        aria-hidden={props.chat !== undefined ? 'true' : undefined}
      >
        {props.children}
      </div>
      {props.contributions}
    </div>
  )
}
