import type { AgentHqApiClient } from '@adea-ai/api-client'
import { settledData } from '@adea-ai/data'
import {
  modelConnectionsQueryKeys,
  useModelConnectionsQuery,
} from '@adea-ai/data/model-connections'
import { keepFocusWhile } from '@adea-ai/app-ui/lib/focus-when-drawn'
import { Button } from '@adea-ai/ui/components/ui/button'
import { useQueryClient } from '@tanstack/solid-query'
import { createMemo, createSignal, Show } from 'solid-js'

import { projectSelectableModels } from './lead-model-state'
import { type ModelSetupAction, type ModelSetupBlock, modelSetupBlock } from './model-setup-state'
import { requestAddProvider } from './provider-setup-intent'
import { settingsSectionHash, type SettingsSection } from './settings-section'

export type ModelSetup = Readonly<{
  /** Why no model can run, with the action that fixes it; undefined while one is ready. */
  block: () => ModelSetupBlock | undefined
  /** The action is running. */
  busy: () => boolean
  run: (action: ModelSetupAction) => Promise<void>
}>

/**
 * Opens Settings › Machines › Providers, where providers are connected. `add` also opens its Connect
 * provider dialog, so the person lands on the step that fixes the block.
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
 * The workspace's model setup, for every surface that offers models. It reads the same inventory
 * query the pickers use (one request).
 */
export function useModelSetup(client: AgentHqApiClient, workspaceId: () => string): ModelSetup {
  const queryClient = useQueryClient()
  const inventory = useModelConnectionsQuery(client, workspaceId)
  const [busy, markBusy] = createSignal(false)
  // The button is disabled while it runs: a Retry that failed gives it focus back for the next try.
  const setBusy = keepFocusWhile(markBusy)

  /** Kept while the models are asked again, or the line it explains would come and go. */
  const failure = createMemo<Readonly<{ workspaceId: string; error: unknown }> | undefined>(
    (before) => {
      const id = workspaceId()
      if (inventory.isError) return { workspaceId: id, error: inventory.error }
      return inventory.isPending && before?.workspaceId === id ? before : undefined
    }
  )

  const block = createMemo(() => {
    const listed = settledData(inventory)
    return modelSetupBlock({
      readyModels: projectSelectableModels(listed).length,
      providers: listed?.connections.length,
      error: failure()?.error,
    })
  })

  const run = async (action: ModelSetupAction) => {
    if (action === 'open_providers') {
      // With no provider at all, the fix is adding one: open straight on it.
      openProviderSettings({ add: block()?.kind === 'no_provider' })
      return
    }
    setBusy(true)
    try {
      await queryClient.invalidateQueries({
        queryKey: modelConnectionsQueryKeys.all(workspaceId()),
      })
    } finally {
      setBusy(false)
    }
  }

  return { block, busy, run }
}

/**
 * Why a configured Agent still reads Needs setup. Only what the person has to fix: a start still
 * under way, or a failed read, is not that.
 */
export function agentSetupBlocked(setup: ModelSetup | undefined): string | undefined {
  const block = setup?.block()
  return block && ['no_provider', 'no_ready_model'].includes(block.kind) ? block.text : undefined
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
                {action().label}
              </Button>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
