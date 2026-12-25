import type { ApiModelFundingSource } from '@adea-ai/api-client/model-connections'
import { providerName } from '@adea-ai/types/model-providers'
import type { SelectableModel } from './lead-model-state'

const FUNDING_LABELS: Readonly<Record<ApiModelFundingSource, string>> = {
  byo_api: 'Your API key',
  external_subscription: 'Your subscription',
  hq_managed: 'ADEA credits',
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

/**
 * The account a model is paid from, for a person: nothing for a key saved on this machine, which the
 * machine names only by an internal reference (`openai-key:` and a digest).
 */
export function accountLabel({ accountRef }: Readonly<{ accountRef: string }>): string | undefined {
  return /-key:[0-9a-f]{32}$/.test(accountRef) ? undefined : accountRef
}

/** Who pays, by name. The machine writes the provider's id into the name of a key it holds. */
export function payerName(
  funding: Readonly<{ provider: string; fundingOwner: Readonly<{ displayName: string }> }>
): string {
  const { provider, fundingOwner } = funding
  return fundingOwner.displayName === `Your ${provider} API key`
    ? `Your ${providerName(provider)} API key`
    : fundingOwner.displayName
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
          .map((model) =>
            [providerName(model.provider), accountLabel(model)].filter(Boolean).join(' · ')
          )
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
  return `${lead.choice.providerModel} is paid with ${FUNDING_LABELS[lead.fundingSource].toLowerCase()}, so ADEA will refuse to prepare this turn. Pick a model paid with ${FUNDING_LABELS[payer].toLowerCase()}.`
}
