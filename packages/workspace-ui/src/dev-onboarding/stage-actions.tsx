import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { Show } from 'solid-js'
import { type JSX } from '@solidjs/web'

/** A stage's buttons: Back on the start side, Skip and the primary action on the end side. */
export function StageActions(props: {
  onBack?: (() => void) | undefined
  onSkip?: (() => void) | undefined
  skipLabel?: string
  primary: string
  onPrimary: () => void
  disabled?: boolean
  busy?: boolean
  /** The primary button, for a stage that gives it focus. */
  primaryRef?: (element: HTMLButtonElement) => void
  /** Why the primary action is off, said beside it. */
  note?: string | undefined
}): JSX.Element {
  return (
    <div class="flex flex-wrap items-center justify-end gap-2 pt-2" data-onboarding-actions>
      <Show when={props.onBack}>
        {(back) => (
          <Button type="button" variant="ghost" size="sm" onClick={() => back()()}>
            Back
          </Button>
        )}
      </Show>
      <span class="flex-1" />
      <Show when={props.note}>
        {(note) => (
          <span class="text-xs text-muted-foreground" role="status">
            {note()}
          </span>
        )}
      </Show>
      <Show when={props.onSkip}>
        {(skip) => (
          <Button type="button" variant="ghost" size="sm" onClick={() => skip()()}>
            {props.skipLabel ?? 'Skip'}
          </Button>
        )}
      </Show>
      <Button
        ref={(element) => props.primaryRef?.(element)}
        type="button"
        size="sm"
        disabled={props.disabled || props.busy}
        onClick={() => props.onPrimary()}
      >
        <Show when={props.busy} fallback={props.primary}>
          <Spinner size="inline" label={props.primary} />
        </Show>
      </Button>
    </div>
  )
}
