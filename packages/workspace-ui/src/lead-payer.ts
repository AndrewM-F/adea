import type { ApiModelFundingSource } from '@adea-ai/api-client/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import type { SelectableModel } from './lead-model-state'

const FUNDING_LABELS: Readonly<Record<ApiModelFundingSource, string>> = {
  byo_api: 'Your API key',
  external_subscription: 'Your subscription',
  hq_managed: 'Adea credits',
}
const FUNDING_ORDER: readonly ApiModelFundingSource[] = [
  'byo_api',
  'external_subscription',
  'hq_managed',
]

/** How a payer reads in the composer: the funding source, or that none was asked for. */
export function payerLabel(source: ApiModelFundingSource | undefined): string {
  return source ? FUNDING_LABELS[source] : 'Any payer'
}

export type PayerOption = Readonly<{
  fundingSource: ApiModelFundingSource
  label: string
  /** The accounts the machine lists with ready models for this funding source. */
  detail: string
}>

/**
 * The payers a turn can ask for: each funding source the machine's model inventory reports with at
 * least one ready model, in a fixed order. Only what the inventory lists is offered; a pick is a
 * request Adea enforces at prepare, never a payer this view decides.
 */
export function payerOptions(models: readonly SelectableModel[]): readonly PayerOption[] {
  return FUNDING_ORDER.flatMap((fundingSource) => {
    const accounts = [
      ...new Set(
        models
          .filter((model) => model.fundingSource === fundingSource)
          .map((model) => `${providerName(model.provider)} · ${model.accountRef}`)
      ),
    ]
    return accounts.length
      ? [{ fundingSource, label: FUNDING_LABELS[fundingSource], detail: accounts.join(', ') }]
      : []
  })
}

/**
 * A warning when the picked lead model's connection declares another funding source than the
 * payer asked for: Adea refuses to prepare that turn rather than pay another way.
 */
export function payerConflict(
  payer: ApiModelFundingSource | undefined,
  lead: SelectableModel | null | undefined
): string | null {
  if (!payer || !lead || lead.fundingSource === payer) return null
  return `${lead.choice.providerModel} is paid with ${FUNDING_LABELS[lead.fundingSource].toLowerCase()}, so Adea will refuse to prepare this turn. Pick a model paid with ${FUNDING_LABELS[payer].toLowerCase()}.`
}
