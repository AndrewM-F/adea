import { CircleAlert, CircleCheck, Info, Lock } from '@lucide/solid'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Show, omit } from 'solid-js'
import { type JSX } from '@solidjs/web'

export type ModelPaneNoticeTone = 'ok' | 'warn' | 'bad' | 'info' | 'lock'

const toneClass: Readonly<Record<ModelPaneNoticeTone, string>> = {
  ok: 'bg-success/12 [&>svg]:text-success',
  warn: 'bg-warning/12 [&>svg]:text-warning',
  bad: 'bg-destructive/12 [&>svg]:text-destructive',
  info: 'bg-foreground/6 [&>svg]:text-muted-foreground',
  lock: 'bg-foreground/6 [&>svg]:text-muted-foreground',
}

const icons: Readonly<Record<ModelPaneNoticeTone, () => JSX.Element>> = {
  ok: () => <CircleCheck aria-hidden="true" class="size-3.5 shrink-0" />,
  warn: () => <CircleAlert aria-hidden="true" class="size-3.5 shrink-0" />,
  bad: () => <CircleAlert aria-hidden="true" class="size-3.5 shrink-0" />,
  info: () => <Info aria-hidden="true" class="size-3.5 shrink-0" />,
  lock: () => <Lock aria-hidden="true" class="size-3.5 shrink-0" />,
}

/** One short inline notice for the Agent models pane, with at most one action. */
export function ModelPaneNotice(
  props: {
    tone: ModelPaneNoticeTone
    text: string
    /** `busy`: the action is running; the button keeps its label and shows a spinner. */
    action?: { label: string; onClick: () => void; busy?: boolean }
  } & Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'>
) {
  const local = props
  const rest = omit(props, 'tone', 'text', 'action')
  return (
    <div
      {...rest}
      class={`flex min-h-9 items-center gap-2 rounded-md py-1 ps-3 pe-1.5 text-sm ${toneClass[local.tone]}`}
      data-tone={local.tone}
    >
      {icons[local.tone]()}
      <span role="status" class="min-w-0 flex-1 truncate" title={local.text}>
        {local.text}
      </span>
      <Show when={local.action}>
        {(action) => (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            class="shrink-0"
            disabled={action().busy}
            onClick={() => action().onClick()}
          >
            <Show when={action().busy}>
              <Spinner size="inline" label={false} />
            </Show>
            {action().label}
          </Button>
        )}
      </Show>
    </div>
  )
}
