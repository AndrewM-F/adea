import type { ModelOption } from '@adea-ai/ui/components/composites/model-selector'

import type { ComposerHarnessModels, ComposerModelOption } from './index'

/**
 * The Customize model pin as the shared ModelSelector's options.
 *
 * The composer's value contract is unchanged: `modelId` absent or `''` means no
 * pin (the Control Plane chooses), and choosing that row reports `''`. That
 * choice is the first row, not a model, so it is labelled as the default and
 * never stands in for one. Every other row is a host-supplied option as given:
 * nothing is added, a blank id (which would collide with the default) is
 * dropped, a repeated id keeps its first entry, and a `disabledReason` keeps the
 * option listed but unselectable with that reason beside it.
 */
export const CONTROL_PLANE_DEFAULT_MODEL_ID = ''

const DEFAULT_PROVIDER = 'Models'

export function composerModelSelectorOptions(
  options: readonly ComposerModelOption[]
): ModelOption[] {
  const seen = new Set<string>([CONTROL_PLANE_DEFAULT_MODEL_ID])
  const models: ModelOption[] = [
    {
      id: CONTROL_PLANE_DEFAULT_MODEL_ID,
      label: 'Control Plane default',
      provider: 'Default',
      description: 'No pin: the Control Plane resolves the model.',
    },
  ]
  for (const option of options) {
    if (option.id.trim() === '' || seen.has(option.id)) continue
    seen.add(option.id)
    models.push({
      id: option.id,
      label: option.label,
      provider: option.provider?.trim() || DEFAULT_PROVIDER,
      ...(option.description ? { description: option.description } : {}),
      ...(option.disabledReason?.trim() ? { disabledReason: option.disabledReason } : {}),
    })
  }
  return models
}

/** The selector's value for a stored pin: an absent pin is the default row. */
export function composerModelSelectorValue(modelId: string | undefined): string {
  return modelId ?? CONTROL_PLANE_DEFAULT_MODEL_ID
}

/**
 * The id to report for a choice, or `undefined` when the choice must not be
 * reported: unknown to the list, or disabled by the host.
 */
export function composerModelChoice(
  options: readonly ComposerModelOption[],
  id: string
): string | undefined {
  const option = composerModelSelectorOptions(options).find((model) => model.id === id)
  if (!option || option.disabledReason !== undefined) return undefined
  return option.id
}

/**
 * The tabbed harness and model selector's options: one tab that pins nothing, then one tab per
 * harness holding that harness's own default followed by its models. An option id is the harness
 * id and the model id joined by a NUL, so one choice names both pins.
 */
const HARNESS_MODEL_SEPARATOR = '\u0000'
const AUTOMATIC_PROVIDER = 'Automatic'

export function composerHarnessModelId(harnessId: string | undefined, modelId: string | undefined) {
  return `${harnessId ?? ''}${HARNESS_MODEL_SEPARATOR}${modelId ?? ''}`
}

export function composerHarnessModelSelectorOptions(
  harnesses: readonly ComposerHarnessModels[]
): ModelOption[] {
  const models: ModelOption[] = [
    {
      id: composerHarnessModelId(undefined, undefined),
      label: 'Control Plane default',
      provider: AUTOMATIC_PROVIDER,
      description: 'No pin: the Control Plane resolves the harness and model.',
    },
  ]
  const seenHarness = new Set<string>([''])
  for (const harness of harnesses) {
    if (harness.id.trim() === '' || seenHarness.has(harness.id)) continue
    seenHarness.add(harness.id)
    const provider = harness.label.trim() || harness.id
    models.push({
      id: composerHarnessModelId(harness.id, undefined),
      label: 'Harness default',
      provider,
      description: 'No model pin: the harness uses its own.',
    })
    const seen = new Set<string>([''])
    for (const option of harness.models) {
      if (option.id.trim() === '' || seen.has(option.id)) continue
      seen.add(option.id)
      models.push({
        id: composerHarnessModelId(harness.id, option.id),
        label: option.label,
        provider,
        ...(option.description ? { description: option.description } : {}),
        ...(option.disabledReason?.trim() ? { disabledReason: option.disabledReason } : {}),
      })
    }
  }
  return models
}

/**
 * The harness and model a choice names, or `undefined` when the choice must not be reported:
 * unknown to the list, or disabled by the host. An empty id means that pin is cleared.
 */
export function composerHarnessModelChoice(
  harnesses: readonly ComposerHarnessModels[],
  id: string
): Readonly<{ harnessId: string; modelId: string }> | undefined {
  const option = composerHarnessModelSelectorOptions(harnesses).find((model) => model.id === id)
  if (!option || option.disabledReason !== undefined) return undefined
  const [harnessId = '', modelId = ''] = option.id.split(HARNESS_MODEL_SEPARATOR)
  return { harnessId, modelId }
}

/** The harness whose tab is named `provider`, for the tab's mark. */
export function composerHarnessOfProvider(
  harnesses: readonly ComposerHarnessModels[],
  provider: string
): string | undefined {
  return harnesses.find((harness) => (harness.label.trim() || harness.id) === provider)?.id
}
