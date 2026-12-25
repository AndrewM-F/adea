import { RefreshCw, Sun } from '@lucide/solid'
import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { deviceDateFormat } from './device-date-format'

const dayFormatter = deviceDateFormat('brief-day', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
})
const timeFormatter = deviceDateFormat('message-time', { hour: 'numeric', minute: '2-digit' })

/** "Fri, Dec 19 · 8:00 AM": the day and time a brief or check-in was posted. */
export function briefStamp(iso: string): string {
  const at = new Date(iso)
  return `${dayFormatter().format(at)} · ${timeFormatter().format(at)}`
}

/**
 * A brief's text for the shared Markdown body, which reads no backslash escapes and would show
 * them ("web \#10"). ADEA writes a brief itself and escapes every word that is someone else's, so
 * each escaped character shows as itself. One that could open a mark or a link gets a zero-width
 * space after it, which keeps it plain text.
 */
export const briefMarkdown = (text: string): string =>
  text.replace(/\\([!-/:-@[-`{-~])/g, (_, mark: string, at: number) =>
    '*~]'.includes(mark) || (mark === '_' && !/[A-Za-z0-9]/.test(text[at - 1] ?? ''))
      ? `${mark}\ufeff`
      : mark
  )

/**
 * Octy's morning brief or a check-in, as a card in its main conversation (adea#446, canvas
 * ChM6Orchestrator): a titled header with the day and time, then what Octy wrote.
 */
export function OctyBriefCard(props: {
  kind: 'brief' | 'check_in'
  createdAt: string
  children: JSX.Element
}) {
  return (
    <section
      aria-label={props.kind === 'brief' ? 'Morning brief' : 'Check-in'}
      class="flex min-w-0 flex-col gap-2 rounded-lg border p-3"
    >
      <header class="flex min-w-0 flex-wrap items-center gap-x-2 text-sm font-medium">
        <Show
          when={props.kind === 'brief'}
          fallback={
            <RefreshCw aria-hidden="true" size={16} class="text-muted-foreground shrink-0" />
          }
        >
          <Sun aria-hidden="true" size={16} class="text-muted-foreground shrink-0" />
        </Show>
        <span class="truncate">{props.kind === 'brief' ? 'Morning brief' : 'Check-in'}</span>
        <span class="text-muted-foreground ml-auto shrink-0 text-xs font-normal">
          {briefStamp(props.createdAt)}
        </span>
      </header>
      <div class="min-w-0 wrap-anywhere">{props.children}</div>
    </section>
  )
}
