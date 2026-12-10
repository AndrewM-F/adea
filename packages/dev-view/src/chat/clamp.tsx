// A long block of prose held to a few lines, with "Show more" to read the rest. A narrow
// thread (the Agent view's threads panel) uses it so one long reply or a dump of output does
// not push the rest of the thread out of view.
import { createSignal, Show } from 'solid-js'
import { type JSX } from '@solidjs/web'
import { Button } from '@adea-ai/ui/components/ui/button'

/** Past this many characters, or lines, a reply is held to its first few lines. */
export const CLAMP_CHARS = 600
export const CLAMP_LINES = 10

/** Whether `text` is long enough to be held behind "Show more". */
export function isLongProse(
  text: string,
  limits: Readonly<{ chars: number; lines: number }> = { chars: CLAMP_CHARS, lines: CLAMP_LINES }
): boolean {
  if (text.length > limits.chars) return true
  let lines = 1
  for (const character of text) if (character === '\n' && ++lines > limits.lines) return true
  return false
}

/**
 * Holds `children` to the height of a few lines while `long` and closed. The toggle names what it
 * opens, so a screen reader hears "Show more" with its state.
 */
export function Clamp(props: {
  long: boolean
  children: JSX.Element
  /** Classes that hold the closed block's height; the default is about ten lines of prose. */
  closedClass?: string
}): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const closed = () => props.long && !open()
  return (
    <div class="flex min-w-0 flex-col gap-1" data-clamp={closed() ? 'closed' : 'open'}>
      <div class={closed() ? (props.closedClass ?? 'max-h-60 overflow-hidden') : 'contents'}>
        {props.children}
      </div>
      <Show when={props.long}>
        <div>
          <Button
            size="xs"
            variant="link"
            aria-expanded={open() ? 'true' : 'false'}
            onClick={() => setOpen(!open())}
          >
            {open() ? 'Show less' : 'Show more'}
          </Button>
        </div>
      </Show>
    </div>
  )
}
