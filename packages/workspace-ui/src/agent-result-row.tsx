import { Dynamic } from '@solidjs/web'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Button } from '@adea-ai/ui/components/ui/button'
import { fastIcon } from '@adea-ai/ui/lib/fast-icon'
import {
  Archive,
  ArrowUpRight,
  Download,
  FileCode,
  FileText,
  GitPullRequest,
  Image,
  Link,
  Presentation,
  Table,
} from '@lucide/solid'
import { createMemo, Show } from 'solid-js'

import { resultAgeOf, type AgentResult, type ResultIcon } from './agent-results-model'

const ICONS = {
  file: fastIcon(FileText),
  code: fastIcon(FileCode),
  image: fastIcon(Image),
  table: fastIcon(Table),
  slides: fastIcon(Presentation),
  pr: fastIcon(GitPullRequest),
  archive: fastIcon(Archive),
  link: fastIcon(Link),
} as const satisfies Record<ResultIcon, unknown>
const DownloadIcon = fastIcon(Download)
const ArrowUpRightIcon = fastIcon(ArrowUpRight)

/** One result: opened when it has an address, with a jump to where it came from. */
export function ResultRow(props: {
  result: AgentResult
  now?: Date
  /** Leaves out where it came from, beside the Task that lists it. */
  hideSource?: boolean
  onOpenTask?: (taskId: string) => void
  onOpenConversation?: (channelId: string) => void
}) {
  const age = createMemo(() => resultAgeOf(props.result, props.now))
  const jump = () => {
    const source = props.result.source
    if (source.kind === 'task') {
      const open = props.onOpenTask
      return open
        ? {
            label: 'Go to task',
            name: `Go to task: ${source.title}`,
            run: () => open(source.taskId),
          }
        : undefined
    }
    const open = props.onOpenConversation
    return open
      ? {
          label: 'Go to conversation',
          name: `Go to conversation with ${source.title}`,
          run: () => open(source.channelId),
        }
      : undefined
  }
  const sourceLine = () => {
    const result = props.result
    if (props.hideSource) return result.kind.label
    return result.source.kind === 'task'
      ? `${result.kind.label} · from ${result.source.title}`
      : `${result.kind.label} · from your conversation with ${result.source.title}`
  }
  const downloadHref = () => {
    const result = props.result
    return result.download ? result.href : undefined
  }
  const body = () => (
    <span class="flex min-w-0 flex-1 items-start gap-2 py-1.5 text-start font-normal">
      <Dynamic
        component={ICONS[props.result.kind.icon]}
        aria-hidden="true"
        class="size-4 shrink-0 text-muted-foreground"
      />
      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
        <span class="min-w-0 truncate text-sm font-medium" data-result-title="">
          {props.result.title}
        </span>
        {/* The age ends the second line, so a narrow sidebar keeps the title's room. */}
        <span class="flex min-w-0 items-baseline gap-2 text-xs text-muted-foreground">
          <span class="min-w-0 flex-1 truncate" data-result-source="">
            {sourceLine()}
          </span>
          <span class="shrink-0 tabular-nums">{age()}</span>
        </span>
      </span>
    </span>
  )
  return (
    <li
      class="group flex min-w-0 items-center gap-1"
      data-result-key={props.result.key}
      data-result-group={props.result.kind.group}
    >
      <Show
        when={props.result.href || jump()}
        fallback={
          // Nothing to open is a line to read, not a dimmed button.
          <div class="flex min-w-0 flex-1 items-start px-3 text-sm" title={props.result.title}>
            {body()}
          </div>
        }
      >
        <Show
          when={props.result.href}
          fallback={
            <Button
              type="button"
              variant="ghost"
              class="h-auto min-w-0 flex-1 items-start justify-start"
              title={props.result.title}
              onClick={() => jump()!.run()}
            >
              {body()}
            </Button>
          }
        >
          {(href) => (
            <>
              <Button
                as="a"
                href={href()}
                target="_blank"
                rel="noreferrer noopener"
                variant="ghost"
                class="h-auto min-w-0 flex-1 items-start justify-start"
                title={props.result.title}
                data-result-open=""
              >
                {body()}
              </Button>
              <Show when={downloadHref()}>
                {(target) => (
                  <ActionButton
                    as="a"
                    href={target()}
                    download={props.result.download}
                    // Another site's file ignores `download` and navigates: never in place of the app.
                    target="_blank"
                    rel="noreferrer noopener"
                    variant="ghost"
                    size="icon-xs"
                    class="shrink-0"
                    tooltip="Download"
                    aria-label={`Download ${props.result.title}`}
                    data-result-download=""
                  >
                    <DownloadIcon aria-hidden="true" />
                  </ActionButton>
                )}
              </Show>
              <Show when={jump()}>
                {(target) => (
                  <ActionButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    class="shrink-0"
                    tooltip={target().label}
                    aria-label={target().name}
                    data-result-jump=""
                    onClick={() => target().run()}
                  >
                    <ArrowUpRightIcon aria-hidden="true" />
                  </ActionButton>
                )}
              </Show>
            </>
          )}
        </Show>
      </Show>
    </li>
  )
}
