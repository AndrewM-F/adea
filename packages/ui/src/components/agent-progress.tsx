import { Bot } from '@lucide/solid'
import { formatDuration } from '@adea-ai/ui/components/ui/trace'
import { type JSX } from '@solidjs/web'
import { createMemo, createSignal, onCleanup, Show } from 'solid-js'

import { cn } from '../lib/utils'

const LINE_MS = 5_000

/** What a wait says first, one after another. General on purpose: many agents report no steps. */
const LINES = ['Thinking…', 'Working on it…', 'Looking into it…', 'Putting it together…'] as const
/** Then these take turns, so a long wait never reads as almost done. */
const LONG_LINES = ['Still thinking…', 'Still working on it…', 'Taking a little longer…'] as const

/**
 * The one sign, in every chat, that an agent is busy with an answer: its icon breathing, a line
 * that changes every few seconds, and how long it has been. An agent that reports its steps shows
 * them beside this; for one that reports nothing the lines stand in.
 */
export function AgentProgress(props: {
  /** The agent's own icon, filling a 1.25rem box; without it, the bot icon. */
  mark?: () => JSX.Element
  /** Says something else than the usual lines, such as that a message is still being sent. */
  lines?: readonly string[]
  /** When the wait began, in epoch milliseconds; without it no time shows. */
  since?: number
  /** Nothing is happening any more that is known of: the icon rests. */
  still?: boolean
  /** What a screen reader finds here: the changing lines would only repeat themselves. */
  label?: string
}): JSX.Element {
  const [now, setNow] = createSignal(Date.now())
  const timer = setInterval(() => setNow(Date.now()), 1_000)
  onCleanup(() => clearInterval(timer))
  // Other lines start from their own first one.
  const start = createMemo(() => ({ lines: props.lines, at: Date.now() }))
  const line = createMemo(() => {
    const { lines, at } = start()
    const turn = Math.floor(Math.max(0, now() - at) / LINE_MS)
    if (lines) return lines[turn % lines.length]
    return LINES[turn] ?? LONG_LINES[(turn - LINES.length) % LONG_LINES.length]
  })
  const elapsed = () => {
    const seconds = props.since === undefined ? 0 : (now() - props.since) / 1_000
    return seconds >= 1 ? formatDuration(seconds) : undefined
  }
  return (
    // Side room for the ring that leaves the icon: a message clips what goes past its edge.
    <div
      data-slot="agent-progress"
      class="flex min-w-0 items-center gap-2.5 px-1.5 py-1 text-sm text-muted-foreground"
    >
      <span
        aria-hidden="true"
        class={cn('workspace-agent-progress size-5 place-items-center', {
          'workspace-agent-progress--still': props.still,
        })}
      >
        {props.mark ? props.mark() : <Bot class="size-5" />}
      </span>
      <span class="sr-only">{props.label ?? 'Working'}</span>
      <span aria-hidden="true" class="min-w-0">
        <Show when={line()} keyed>
          {(text) => <span class="workspace-agent-progress__line">{text}</span>}
        </Show>
      </span>
      <Show when={elapsed()}>
        {(time) => (
          <span aria-hidden="true" class="shrink-0 text-xs tabular-nums">
            {time()}
          </span>
        )}
      </Show>
    </div>
  )
}
