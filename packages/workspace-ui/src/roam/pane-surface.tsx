// The Pi Roam conversation pane, loaded when a session is first opened.
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import { EmptyState } from '@adea-ai/ui/components/ui/empty'
import { LoadingBar } from '@adea-ai/ui/components/ui/progress'
import { Loading, onSettled, type ComponentProps } from 'solid-js'

/** Set by a press of Try again: a failure that comes back takes the focus that went with it. */
let pressed = false

/** The session stays open behind it: leaving is what makes the window forget the session. */
function RoamPaneFailure(props: { retry(): void }) {
  let failure: HTMLDivElement | undefined
  onSettled(() => {
    if (pressed && document.activeElement === document.body)
      failure?.querySelector<HTMLElement>('button')?.focus()
    pressed = false
  })
  const offline = navigator.onLine === false
  return (
    <EmptyState
      ref={(element: HTMLDivElement) => (failure = element)}
      announceAs="alert"
      headingLevel={2}
      title="Couldn’t open the conversation"
      detail={
        offline
          ? 'Check your connection, then try again.'
          : 'If trying again does not help, save unsent text, then reload ADEA.'
      }
      action={() => {
        pressed = true
        props.retry()
      }}
      actionLabel="Try again"
    />
  )
}

const LazyRoamPane = lazy(
  () => import('./roam-pane').then((module) => ({ default: module.RoamPane })),
  { failed: RoamPaneFailure }
)

export function RoamPane(props: ComponentProps<typeof LazyRoamPane>) {
  return (
    <Loading fallback={<LoadingBar label="Opening the conversation" />}>
      <LazyRoamPane {...props} />
    </Loading>
  )
}
