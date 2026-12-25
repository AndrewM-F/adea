// Why the workspace has no model to run, and the one action that fixes it. Pure: the Agent view's
// model pickers, its composer line and Settings › Agent models read the same answer, so a missing
// Pi host or provider key is named the same way everywhere instead of an empty "Workspace default".
import type { ApiProviderKey } from '@adea-ai/api-client'

import { errorFields, piHostDownText, piHostStartable, piHostStarting } from './pi-host-status'

/**
 * What fixes the block: start this machine's Pi host, open Settings › Octy (where its switch is) or
 * Settings › Providers, or read again.
 */
export type ModelSetupAction = 'start_host' | 'open_octy' | 'open_providers' | 'retry'

export type ModelSetupBlock = Readonly<{
  kind: 'host_down' | 'host_starting' | 'no_provider' | 'no_ready_model' | 'desktop_only' | 'failed'
  text: string
  action?: Readonly<{ kind: ModelSetupAction; label: string }>
}>

type ErrorLike = Readonly<{ status?: unknown }>

const status = (error: unknown) =>
  typeof error === 'object' && error !== null ? (error as ErrorLike).status : undefined

export const OPEN_PROVIDERS = Object.freeze({
  kind: 'open_providers',
  label: 'Add provider key',
} as const)

/**
 * The block for a workspace with `readyModels` ready models, from the provider keys read (which
 * the desktop answers with the Pi host's state) and the model inventory read. Undefined while a
 * model is ready, or while nothing has answered yet.
 */
export function modelSetupBlock(input: {
  readyModels: number
  keys: Readonly<{ connections: readonly ApiProviderKey[] }> | undefined
  keysError: unknown
  /** The inventory answered (with or without models). */
  inventoryLoaded: boolean
  inventoryError: unknown
}): ModelSetupBlock | undefined {
  if (input.readyModels > 0) return undefined
  if (piHostStarting(input.keysError))
    return { kind: 'host_starting', text: 'Pi host is starting.' }
  const down = piHostDownText(input.keysError)
  if (down)
    return {
      kind: 'host_down',
      text: down,
      action: piHostStartable(input.keysError)
        ? { kind: 'start_host', label: 'Start Pi host' }
        : errorFields(input.keysError).reason === 'disabled'
          ? { kind: 'open_octy', label: 'Open Octy' }
          : { kind: 'open_providers', label: 'Open Providers' },
    }
  // Only ADEA Desktop on the workspace's machine holds keys; a browser names where to go.
  if (status(input.keysError) === 404 && !input.inventoryLoaded)
    return { kind: 'desktop_only', text: 'Manage providers in ADEA Desktop.' }
  if (input.keys) {
    const held = input.keys.connections.some((key) => key.status !== 'revoked')
    if (!held)
      return { kind: 'no_provider', text: 'Octy needs a provider API key.', action: OPEN_PROVIDERS }
    if (input.inventoryLoaded)
      return {
        kind: 'no_ready_model',
        text: 'No model is ready yet.',
        action: { kind: 'open_providers', label: 'Set up models' },
      }
  }
  if (input.inventoryError)
    return {
      kind: 'failed',
      text: 'Couldn’t load models.',
      action: { kind: 'retry', label: 'Retry' },
    }
  return undefined
}
