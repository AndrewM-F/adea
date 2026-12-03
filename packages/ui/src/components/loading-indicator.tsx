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
      role="status"
      aria-busy="true"
      aria-label={props.label}
      class={cn('flex min-h-16 items-center justify-center p-4 text-muted-foreground', props.class)}
    >
      {/* The region carries the status and its name; the glyph has no text node of its own, so
          no caption can show even where the visually-hidden style does not reach. */}
      <Spinner label={false} />
    </div>
  )
}
