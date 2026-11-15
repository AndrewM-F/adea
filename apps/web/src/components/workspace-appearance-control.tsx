import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Palette } from 'lucide-solid'
import { createEffect, createSignal, on, Show } from 'solid-js'
import lazyComponent from './lazy-component'

const AppearanceControl = lazyComponent(
  () =>
    import('@adea-ai/app-framework/appearance-surface').then((module) => module.AppearanceControl),
  { ssr: false, loading: () => <AppearanceLoading /> }
)

// The Terminal and Code rows load with the panel, not with the top bar.
const TerminalAppearanceRows = lazyComponent<{ runtime?: DevRuntimeService }>(
  () =>
    import('@adea-ai/workspace-ui/appearance-rows').then((module) => module.TerminalAppearanceRows),
  { ssr: false }
)
const CodeAppearanceRows = lazyComponent<Record<never, never>>(
  () => import('@adea-ai/workspace-ui/appearance-rows').then((module) => module.CodeAppearanceRows),
  { ssr: false }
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

/** The panel's tabs: the app-wide look, the terminal, and code. */
export type AppearancePanelTab = 'global' | 'terminal' | 'code'

// Counts requests to open the panel from elsewhere (the Settings Appearance, Terminal and Code
// links). The control opens once per request; a request made before it mounts opens it as it
// mounts. The tab is shared state so a request can name the one to show.
const [openRequests, setOpenRequests] = createSignal(0)
const [panelTab, setPanelTab] = createSignal<AppearancePanelTab>('global')
const [panelRuntime, setPanelRuntime] = createSignal<DevRuntimeService | undefined>()

/** Opens the right-pane Appearance panel from outside the top bar, on the given tab. */
export function requestAppearancePanel(tab: AppearancePanelTab = 'global') {
  setPanelTab(tab)
  setOpenRequests((count) => count + 1)
}

/** The runtime the Terminal tab lists shells from. The workspace frame supplies it. */
export function provideAppearanceRuntime(runtime: DevRuntimeService | undefined) {
  setPanelRuntime(() => runtime)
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
        tab={panelTab()}
        onTabChange={setPanelTab}
        terminalRows={<TerminalAppearanceRows runtime={panelRuntime()} />}
        codeRows={<CodeAppearanceRows />}
      />
    </Show>
  )
}
