/**
 * A terminal pane whose terminal is on its way: the bare terminal surface, blank until the
 * terminal attaches and fills it. A new session goes straight to its live terminal; a "Starting
 * terminal" page in between read as one more screen to get through. The state is said to
 * assistive technology only, unless the start is slow and says what it waits on (`detail`: a
 * sandbox being made, #336).
 *
 * A sandbox being made can take a minute, so its wait shows the Docker Sandboxes mark with a colour wave
 * running through it. The wave is a CSS animation of the text's background (no script, no layout
 * work), so it never holds up the renderer, and it stands still under reduced motion.
 */
import { Show } from 'solid-js'

import './terminal-attaching.css'

/**
 * The Docker Sandboxes mark, as the sandbox's own shell draws it at start (`/etc/profile.d/01-dhi.sh`
 * in Docker's images): ten rows of braille, the same picture the pane shows once it attaches.
 */
export const SANDBOX_WHALE = [
  '⠀⢀⣤⣶⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⣿⣶⣄⠀⣠⣶⣿⣿⣿⣿⣿⣿',
  '⢠⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠀⠀⣿⣿⣿⣿⣿⣿⣿⣿⣷⣿⣿⣿⣿⣿⣿⣿⣿',
  '⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡄⠀⠘⢿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⠏',
  '⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣄⠀⠀⠉⠛⠛⠛⢻⣿⣿⣿⡟⠛⠛⠛⠋⠁⠀',
  '⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣶⣤⣤⣤⣤⣼⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀',
  '⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀',
  '⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀',
  '⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡇⠀⠀⠀⠀⠀⠀',
  '⠘⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡟⠀⠀⠀⠀⠀⠀⠀',
  '⠀⠈⠛⠿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⣿⡿⠟⠋⠀⠀⠀⠀⠀⠀⠀⠀',
].join('\n')

/**
 * What a sandbox's wait shows: the whale with its wave, and the line saying what it waits on. A
 * new Sandbox pane keeps it over its terminal until the guest's shell is ready (terminal-pane.tsx),
 * so the wait reads as one animation from the sandbox being made to its prompt.
 */
export function SandboxWait(props: { detail: string; whale?: boolean }) {
  return (
    <div class="flex h-full flex-col items-center justify-center gap-4">
      <Show when={props.whale !== false}>
        <pre class="dev-sandbox-whale" aria-hidden="true" data-sandbox-whale="">
          {SANDBOX_WHALE}
        </pre>
      </Show>
      <p class="text-sm text-muted-foreground" role="status">
        {props.detail}
      </p>
    </div>
  )
}

export function TerminalAttaching(props: {
  label?: string
  detail?: string
  /** The wait is a sandbox being made: the whale shows above the line. */
  sandbox?: boolean
}) {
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
        {(detail) => <SandboxWait detail={detail()} whale={props.sandbox === true} />}
      </Show>
    </section>
  )
}
