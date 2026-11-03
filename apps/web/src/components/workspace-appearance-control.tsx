import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Palette } from 'lucide-solid'
import { createEffect, createSignal, on, Show } from 'solid-js'
import lazyComponent from './lazy-component'

const AppearanceControl = lazyComponent(
  () =>
    import('@adea-ai/app-framework/appearance-surface').then((module) => module.AppearanceControl),
  { ssr: false, loading: () => <AppearanceLoading /> }
)

function AppearanceLoading() {
  return (
    <ActionButton
      variant="ghost"
      size="icon-sm"
      tooltip="Loading appearance settings"
      tooltipIcon={<Palette aria-hidden="true" />}
      aria-label="Appearance settings"
      aria-busy="true"
      disabled
    >
      <Palette aria-hidden="true" />
    </ActionButton>
  )
}

// Counts requests to open the panel from elsewhere (the Settings Appearance tab). The control
// opens once per request; a request made before it mounts opens it as it mounts.
const [openRequests, setOpenRequests] = createSignal(0)

/** Opens the right-pane Appearance panel from outside the top bar. */
export function requestAppearancePanel() {
  setOpenRequests((count) => count + 1)
}

/** Keep the editor and theme catalogue lazy until the first intentional open. */
export function WorkspaceAppearanceControl() {
  const [accessed, setAccessed] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  createEffect(
    on(
      openRequests,
      () => {
        setOpen(true)
        setAccessed(true)
      },
      { defer: true }
    )
  )
  return (
    <Show
      when={accessed()}
      fallback={
        <ActionButton
          variant="ghost"
          size="icon-sm"
          tooltip="Open appearance settings"
          tooltipIcon={<Palette aria-hidden="true" />}
          aria-label="Appearance settings"
          onClick={() => {
            setOpen(true)
            setAccessed(true)
          }}
        >
          <Palette aria-hidden="true" />
        </ActionButton>
      }
    >
      <AppearanceControl
        open={open()}
        onOpen={() => setOpen(true)}
        onClose={() => setOpen(false)}
      />
    </Show>
  )
}
