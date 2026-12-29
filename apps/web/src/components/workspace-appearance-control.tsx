import { exclusiveSideSheet } from '@adea-ai/app-ui/lib/side-sheet'
import type { DevRuntimeService } from '@adea-ai/dev-view/platform'
import { ActionButton } from '@adea-ai/ui/components/composites/action-button'
import { Palette } from '@lucide/solid'
import { createEffect, createSignal, Show } from 'solid-js'
import lazyComponent from './lazy-component'

const AppearanceControl = lazyComponent(
  () =>
    import('@adea-ai/app-framework/appearance-surface').then((module) => module.AppearanceControl),
  { ssr: false, loading: () => <AppearanceLoading />, dismiss: (props) => props.onClose() }
)

// The Global, Terminal and Code rows load with the panel, not with the top bar. Global's rows come
// in two parts with the UI and Content fonts between them, right under Agent view.
const loadAppearanceRows = () => import('@adea-ai/workspace-ui/appearance-rows')

const GlobalAppearanceRows = lazyComponent<Record<never, never>>(
  () => loadAppearanceRows().then((module) => module.GlobalAppearanceRows),
  { ssr: false }
)
const GlobalAppearanceRowsAfterFonts = lazyComponent<Record<never, never>>(
  () => loadAppearanceRows().then((module) => module.GlobalAppearanceRowsAfterFonts),
  { ssr: false }
)
const TerminalAppearanceRows = lazyComponent<{ runtime?: DevRuntimeService }>(
  () => loadAppearanceRows().then((module) => module.TerminalAppearanceRows),
  { ssr: false }
)
const CodeAppearanceRows = lazyComponent<Record<never, never>>(
  () => loadAppearanceRows().then((module) => module.CodeAppearanceRows),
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

/**
 * Starts loading the panel's code before it is asked for. Settings calls this as it opens, so a
 * hand-over from its Appearance, Terminal or Code link finds the panel ready inside the
 * transition instead of letting the transition end and the panel slide in on its own after.
 */
export function prefetchAppearancePanel() {
  void import('@adea-ai/app-framework/appearance-surface').catch(() => undefined)
  void loadAppearanceRows().catch(() => undefined)
}

/** The runtime the Terminal tab lists shells from. The workspace frame supplies it. */
export function provideAppearanceRuntime(runtime: DevRuntimeService | undefined) {
  setPanelRuntime(() => runtime)
}

/** Keep the editor and theme catalogue lazy until the first intentional open. */
export function WorkspaceAppearanceControl(props?: {
  /** False when the user hid the top-bar button; the sheet still opens from Settings and search. */
  showButton?: boolean
}) {
  const showButton = () => props?.showButton !== false
  const [accessed, setAccessed] = createSignal(false)
  const [open, setOpen] = createSignal(false)
  // Another side sheet taking the edge closes this one as if it were dismissed: the panel is
  // mounted afresh, which reverts an unsaved preview the way Cancel does.
  const [instance, setInstance] = createSignal(1)
  exclusiveSideSheet(open, () => {
    setOpen(false)
    setInstance((count) => count + 1)
  })
  createEffect(
    openRequests,
    () => {
      // The panel reads what is saved as it mounts and when its own button opens it. Opened from
      // here, one mounted earlier would still hold what was saved then (a text size from before a
      // zoom chord, say) and preview it over the app with the first change.
      if (!open()) setInstance((count) => count + 1)
      setOpen(true)
      setAccessed(true)
    },
    { defer: true }
  )
  const control = () => (
    <Show when={instance()} keyed>
      <AppearanceControl
        open={open()}
        onOpen={() => {
          setPanelTab('global')
          setOpen(true)
        }}
        onClose={() => setOpen(false)}
        tab={panelTab()}
        onTabChange={setPanelTab}
        globalRows={<GlobalAppearanceRows />}
        globalRowsAfterFonts={<GlobalAppearanceRowsAfterFonts />}
        terminalRows={<TerminalAppearanceRows runtime={panelRuntime()} />}
        codeRows={<CodeAppearanceRows />}
      />
    </Show>
  )
  return (
    <Show
      when={showButton()}
      fallback={
        // Keep the internal trigger out of layout and focus while letting the portaled side sheet
        // open whenever Settings or search calls `requestAppearancePanel`.
        <Show when={accessed() && open()}>
          <span class="hidden" aria-hidden="true">
            {control()}
          </span>
        </Show>
      }
    >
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
              // The top bar's button always opens on Global; the Settings links name their tab.
              setPanelTab('global')
              setOpen(true)
              setAccessed(true)
            }}
          >
            <Palette aria-hidden="true" />
          </ActionButton>
        }
      >
        {control()}
      </Show>
    </Show>
  )
}
