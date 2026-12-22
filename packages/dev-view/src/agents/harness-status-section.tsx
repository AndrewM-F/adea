/*
 * Agents pane status section (#400): binds the harness controller (canonical
 * run records, the preference overlay, the inventory and the device default
 * read through the gate) to the pure HarnessStatusPane.
 * The section owns no authority and fabricates nothing: an unavailable
 * runtime renders the typed state, and empty runs render idle.
 */
import '@adea-ai/app-ui/dev-view.css'
import { Show } from 'solid-js'

import type { DevOpenRequest } from '../layout/open-request'
import { hasDevUtilitySession, type DevUtilityContextReader } from '../utility-context'
import { createHarnessStatusController } from './harness-status-controller'
import { HarnessStatusPane } from './harness-status-pane'

export type HarnessStatusSectionProps = {
  context: DevUtilityContextReader
  /** Shows a session's terminal in the Dev view: where a resumed run's agent now runs. */
  onOpenSession?: (target: Omit<DevOpenRequest, 'at'> & { projectId: string }) => void
}

export function HarnessStatusSection(props: HarnessStatusSectionProps) {
  const context = () => props.context()
  const runtime = () => context().runtime
  const harness = createHarnessStatusController(() => props.context(), {
    onReopened: (target) => props.onOpenSession?.({ ...target, agent: true }),
  })

  return (
    <Show
      when={hasDevUtilitySession(context())}
      fallback={
        <p class="dev-pane-state__line" role="status">
          No session attached.
        </p>
      }
    >
      <Show
        when={runtime().state().status === 'ready'}
        fallback={<p class="dev-pane-state__line">Runtime unavailable</p>}
      >
        <HarnessStatusPane
          runs={harness.runs()}
          preferences={harness.preferences()}
          inventoryRows={harness.inventoryRows()}
          inventoryChecked={harness.inventoryChecked()}
          readErrors={harness.readErrors()}
          onRetry={harness.retryReads}
          busy={harness.busy()}
          {...(harness.actionError() !== undefined ? { actionError: harness.actionError() } : {})}
          defaultSummary={harness.defaultSummary()}
          onMakeDeviceDefault={(row) => void harness.makeDeviceDefault(row)}
          onUseInWorkspace={(row) => void harness.useInWorkspace(row)}
          onSetNativeSettings={(row, on) => void harness.setNativeSettings(row, on)}
          onUseDeviceDefault={() => void harness.useDeviceDefault()}
          onRescan={() => void harness.rescan()}
          onResume={(run) => void harness.resume(run)}
        />
      </Show>
    </Show>
  )
}
