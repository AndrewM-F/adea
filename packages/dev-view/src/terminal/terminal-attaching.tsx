/**
 * A terminal pane whose terminal is on its way: the bare terminal surface, blank until the
 * terminal attaches and fills it. A new session goes straight to its live terminal; a "Starting
 * terminal" page in between read as one more screen to get through. The state is said to
 * assistive technology only, unless the start is slow and says what it waits on (`detail`: a
 * sandbox being made, #336).
 */
import { Show } from 'solid-js'

export function TerminalAttaching(props: { label?: string; detail?: string }) {
  return (
    <section
      class="h-full w-full bg-background"
      aria-label={props.label ? `Integrated terminal — ${props.label}` : 'Integrated terminal'}
      aria-busy="true"
      data-terminal-attaching=""
    >
      <Show
        when={props.detail}
        fallback={
          <p class="sr-only" role="status">
            Starting terminal
          </p>
        }
      >
        {(detail) => (
          <p
            class="flex h-full items-center justify-center text-sm text-muted-foreground"
            role="status"
          >
            {detail()}
          </p>
        )}
      </Show>
    </section>
  )
}
