// Why the workspace has no model to run, and the one action that fixes it. Pure: the Agent view's
// model pickers, its composer line and Settings › Agent models read the same answer, so a missing
// provider is named the same way everywhere instead of an empty "Workspace default".
import { modelsNotServed } from '@adea-ai/data/model-connections'

/** What fixes the block: open Settings › Providers, or read again. */
export type ModelSetupAction = 'open_providers' | 'retry'

export type ModelSetupBlock = Readonly<{
  kind: 'starting' | 'no_provider' | 'no_ready_model' | 'failed'
  text: string
  action?: Readonly<{ kind: ModelSetupAction; label: string }>
}>

const PROVIDERS = Object.freeze({ kind: 'open_providers', label: 'Open Providers' } as const)
const RETRY = Object.freeze({ kind: 'retry', label: 'Retry' } as const)

/**
 * The block for a workspace with `readyModels` ready models among the connections its machine
 * listed. Undefined while a model is ready, or while nothing has answered yet.
 */
export function modelSetupBlock(input: {
  readyModels: number
  /** How many providers the machine listed; undefined until it answered. */
  providers: number | undefined
  error: unknown
}): ModelSetupBlock | undefined {
  const { readyModels, providers, error } = input
  if (readyModels > 0) return undefined
  if (error) {
    // It is asked again on its own. Before Pi Roam's first use, opening Providers downloads it.
    if (modelsNotServed(error))
      return { kind: 'starting', text: 'Pi Roam isn’t running yet.', action: PROVIDERS }
    return (error as { code?: unknown }).code === 'MACHINE_NOT_CONNECTED'
      ? { kind: 'failed', text: 'This workspace’s machine isn’t connected.', action: RETRY }
      : { kind: 'failed', text: 'Couldn’t load models.', action: RETRY }
  }
  if (providers === undefined) return undefined
  return providers === 0
    ? {
        kind: 'no_provider',
        text: 'Octy needs a provider.',
        action: { kind: 'open_providers', label: 'Connect provider' },
      }
    : {
        kind: 'no_ready_model',
        text: 'No model is ready yet.',
        action: PROVIDERS,
      }
}
