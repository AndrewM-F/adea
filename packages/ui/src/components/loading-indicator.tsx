// The one way Adea shows that something is still loading where no skeleton fits: a spinner,
// centred in the space the content will take, with its label for screen readers only. Visible
// "Loading…" captions are not used anywhere in the app.
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { cn } from '../lib/utils'

export function LoadingIndicator(props: {
  /** What is loading, read to screen readers ("Loading settings"). */
  label: string
  class?: string
}) {
  return (
    <div
      data-slot="loading-indicator"
      class={cn('flex min-h-16 items-center justify-center p-4 text-muted-foreground', props.class)}
    >
      {/* The spinner carries the status role and its visually hidden name. */}
      <Spinner label={props.label} />
    </div>
  )
}
