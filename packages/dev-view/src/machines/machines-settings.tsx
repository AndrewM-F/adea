/*
 * Settings › Machines › SSH: the same machines the Agents pane lists, with Add
 * machine as the section's action. Settings has no Dev session, so the
 * context is the local runtime's preference scope, as Archived sessions uses.
 */
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { EmptyDescription } from '@adea-ai/ui/components/ui/empty'
import { Show } from 'solid-js'

import type { DevRuntimeService } from '../platform'
import type { DevUtilityContext } from '../utility-context'
import { ControlLinksSection } from './control-links'
import { MachinesSection } from './machines-section'
import type { MachinePage } from './machine-directory'

function settingsContext(runtime: DevRuntimeService): DevUtilityContext {
  const scope = runtime.preferenceScope?.()
  return { view: 'workspace', runtime, ...(scope ? { scope } : {}), revision: 0 }
}

export function MachinesSettings(props: {
  runtime?: DevRuntimeService | undefined
  /**
   * Opens the selected machine's Execution or Agents page. The Machines settings group (adea#337)
   * passes it; the id is the directory's (`local`, `ssh:`, `direct:`, `device:`).
   */
  onOpenMachinePage?: ((machineId: string, page: MachinePage) => void) | undefined
}) {
  const unavailable = (
    <SettingsSection title="Your machines" bodyLayout="content">
      <EmptyDescription role="status">Other machines need the local runtime.</EmptyDescription>
    </SettingsSection>
  )
  return (
    <Show when={props.runtime} fallback={unavailable}>
      {(runtime) => (
        <Show when={runtime().state().status === 'ready'} fallback={unavailable}>
          <MachinesSection
            variant="settings"
            context={() => settingsContext(runtime())}
            {...(props.onOpenMachinePage ? { onOpenMachinePage: props.onOpenMachinePage } : {})}
          />
          <ControlLinksSection context={() => settingsContext(runtime())} />
        </Show>
      )}
    </Show>
  )
}
