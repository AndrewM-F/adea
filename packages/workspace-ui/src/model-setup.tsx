import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import { useProviderKeysQuery } from '@adea-ai/data/control-plane'
import {
  modelConnectionsQueryKeys,
  useModelConnectionsQuery,
} from '@adea-ai/data/model-connections'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { notify } from '@adea-ai/app-ui/lib/notify'
import { Button } from '@adea-ai/ui/components/ui/button'
import { Spinner } from '@adea-ai/ui/components/ui/spinner'
import { useQueryClient } from '@tanstack/solid-query'
import { createEffect, createSignal, Show } from 'solid-js'

import { inheritMachineKeys } from './inherited-key-setup'
import { projectSelectableModels } from './lead-model-state'
import { type ModelSetupAction, type ModelSetupBlock, modelSetupBlock } from './model-setup-state'
import { PI_HOST_START_FAILED, piHostStartFailureText } from './pi-host-status'
import { requestAddProvider } from './provider-setup-intent'
import { settingsSectionHash, type SettingsSection } from './settings-section'

export type ModelSetup = Readonly<{
  /** Why no model can run, with the action that fixes it; undefined while one is ready. */
  block: () => ModelSetupBlock | undefined
  /** The action is running (Start is waiting on the host). */
  busy: () => boolean
  run: (action: ModelSetupAction) => Promise<void>
}>

/**
 * Opens Settings › Machines › Providers, where provider keys are added and models set up. `add` also opens
 * its Add provider dialog, so the person lands on the step that fixes the block.
 */
export function openProviderSettings(options?: { add?: boolean }) {
  if (options?.add) requestAddProvider()
  openSettingsSection('machine-providers')
}

/** Opens one Settings page by its link. */
export function openSettingsSection(section: SettingsSection) {
  const hash = settingsSectionHash(section)
  if (globalThis.location && globalThis.location.hash !== hash) globalThis.location.hash = hash
}

/**
 * The workspace's model setup, for every surface that offers models. It reads the same provider
 * keys and inventory queries the Providers pane and the pickers use (one request each), and when
 * the Pi host comes back it reads the models again, so they appear without a manual refresh.
 */
export function useModelSetup(client: AgentHqApiClient, workspaceId: () => string): ModelSetup {
  const queryClient = useQueryClient()
  const keys = useProviderKeysQuery(client, workspaceId)
  const inventory = useModelConnectionsQuery(client, workspaceId)
  const [busy, markBusy] = createSignal(false)
  // The button is disabled while it runs: a refused Start gives it focus back for the next try.
  const setBusy = keepFocusWhile(markBusy)
  const refreshModels = () =>
    queryClient.invalidateQueries({ queryKey: modelConnectionsQueryKeys.all(workspaceId()) })

  // The keys answering again means the host serves again: the models behind it can load now.
  // Each time they answer, the workspace takes this machine's keys it has none of its own for.
  createEffect(
    () => [workspaceId(), keys.isSuccess, keys.data?.canManage === true] as const,
    ([id, answered, manages], previous) => {
      if (answered && previous && !previous[1]) void refreshModels()
      // Only a page that manages the keys copies them (a shared viewer leaves them alone).
      if (manages && (!previous || !previous[2] || previous[0] !== id))
        void inheritMachineKeys(client, queryClient, id)
    }
  )

  const block = () =>
    modelSetupBlock({
      readyModels: projectSelectableModels(settledData(inventory)).length,
      keys: settledData(keys),
      keysError: keys.isError ? keys.error : undefined,
      inventoryLoaded: Boolean(settledData(inventory)),
      inventoryError: inventory.isError ? inventory.error : undefined,
    })

  const run = async (action: ModelSetupAction) => {
    if (action === 'open_providers') {
      // With no provider at all, the fix is adding one: open straight on Add provider.
      openProviderSettings({ add: block()?.kind === 'no_provider' })
      return
    }
    if (action === 'open_octy') {
      openSettingsSection('machine-octy')
      return
    }
    setBusy(true)
    try {
      if (action === 'start_host') {
        try {
          await client.startPiHost(workspaceId())
        } catch (error) {
          // Say why in a toast; the button stays for another try. The console keeps the refusal.
          notify('error', PI_HOST_START_FAILED, {
            description: piHostStartFailureText(error),
            key: 'pi-host-start',
          })
          console.warn('ADEA: the Pi host did not start', error)
        }
      }
      await keys.refetch()
      await refreshModels()
    } finally {
      setBusy(false)
    }
  }

  return { block, busy, run }
}

/**
 * Why a configured Agent still reads Needs setup. Only what the person has to fix: a host still
 * starting, or a failed read, is not that.
 */
export function agentSetupBlocked(setup: ModelSetup | undefined): string | undefined {
  const block = setup?.block()
  return block && ['host_down', 'no_provider', 'no_ready_model'].includes(block.kind)
    ? block.text
    : undefined
}

/**
 * One line naming why no model can run, with its fix beside it. Shown where models are picked, so
 * an empty model list always says what to do next.
 */
export function ModelSetupLine(props: { setup: ModelSetup }) {
  return (
    <Show when={props.setup.block()}>
      {(block) => (
        <div
          role="status"
          data-model-setup={block().kind}
          class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs"
        >
          <span class="flex max-w-full min-w-0 items-center gap-2">
            <span aria-hidden="true" class="bg-warning size-1.5 shrink-0 rounded-full" />
            <span class="min-w-0 truncate" title={block().text}>
              {block().text}
            </span>
          </span>
          <Show when={block().action}>
            {(action) => (
              <Button
                type="button"
                variant="outline"
                size="xs"
                class="shrink-0"
                disabled={props.setup.busy()}
                onClick={() => void props.setup.run(action().kind)}
              >
                <Show when={props.setup.busy() && action().kind === 'start_host'}>
                  <Spinner size="inline" label={false} />
                </Show>
                {action().label}
              </Button>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
