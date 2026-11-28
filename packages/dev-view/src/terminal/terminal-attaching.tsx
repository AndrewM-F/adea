/**
 * A terminal pane whose terminal is on its way: the bare terminal surface, blank until the
 * terminal attaches and fills it. A new session goes straight to its live terminal; a "Starting
 * terminal" page in between read as one more screen to get through. The state is said to
 * assistive technology only.
 */
export function TerminalAttaching(props: { label?: string }) {
  return (
    <section
      class="h-full w-full bg-background"
      aria-label={props.label ? `Integrated terminal — ${props.label}` : 'Integrated terminal'}
      aria-busy="true"
      data-terminal-attaching=""
    >
      <p class="sr-only" role="status">
        Starting terminal
      </p>
    </section>
  )
}
