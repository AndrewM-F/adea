import type { RoamModels } from '../../../../../packages/types/src/roam/sessions'
import type { RoamModel } from './roam-closed-session'

/** The model that the workspace pays for, out of what Roam offers, or undefined when it offers none.
 * The person's own default model is never put in its place. */
export function workspaceModel(offered: unknown): RoamModel | undefined {
  const { providers = [] } = (offered ?? {}) as Partial<RoamModels>
  const paying = providers.find(({ paidBy }) => paidBy === 'workspace')
  const model = paying?.models[0]
  return paying && model && { provider: paying.id, model: model.id, thinking: 'off' }
}
