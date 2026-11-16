/** Canonical requested choices only; CP owns selection eligibility and accepted runtime pins. */
export type ModelSelectionReference = Readonly<{
  selectionRef: string
  selectionRevision: number
}>
export type RequestedRoleModelSelections = Readonly<{
  lead?: ModelSelectionReference
  child?: ModelSelectionReference
}>

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
/** Mirrors the agreed strict reference-only transport, without claiming an unpublished SDK export. */
export function parseRequestedRoleModelSelections(
  value: unknown
): RequestedRoleModelSelections | undefined {
  if (value === undefined) return undefined
  if (
    !record(value) ||
    Object.keys(value).length === 0 ||
    Object.keys(value).some((key) => key !== 'lead' && key !== 'child')
  )
    throw new Error('Invalid requested model selections')
  const result: { lead?: ModelSelectionReference; child?: ModelSelectionReference } = {}
  for (const role of ['lead', 'child'] as const) {
    if (!Object.hasOwn(value, role)) continue
    const choice = value[role]
    if (
      !record(choice) ||
      Object.keys(choice).toSorted().join(',') !== 'selectionRef,selectionRevision' ||
      typeof choice.selectionRef !== 'string' ||
      !/^msel_[a-f0-9]{32}$/.test(choice.selectionRef) ||
      typeof choice.selectionRevision !== 'number' ||
      !Number.isSafeInteger(choice.selectionRevision) ||
      choice.selectionRevision < 1
    )
      throw new Error('Invalid requested model selections')
    result[role] = Object.freeze({
      selectionRef: choice.selectionRef,
      selectionRevision: choice.selectionRevision,
    })
  }
  return Object.freeze(result)
}

export function sameRequestedRoleModelSelections(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(parseRequestedRoleModelSelections(left)) ===
    JSON.stringify(parseRequestedRoleModelSelections(right))
  )
}

/** Who pays a lead turn, by funding source: one of the kinds a model connection declares. */
export const REQUESTED_FUNDING_SOURCES = ['byo_api', 'external_subscription', 'hq_managed'] as const
export type RequestedFundingSource = (typeof REQUESTED_FUNDING_SOURCES)[number]
/** The payer a person asked for before the turn, as the strict `{ fundingSource }` transport. */
export type RequestedPayer = Readonly<{ fundingSource: RequestedFundingSource }>

/**
 * A requested payer is a constraint, never authority: prepare refuses a preparation whose disclosed
 * funding differs, and the person still confirms the exact payer before the turn starts.
 */
export function parseRequestedPayer(value: unknown): RequestedPayer | undefined {
  if (value === undefined) return undefined
  if (
    !record(value) ||
    Object.keys(value).join(',') !== 'fundingSource' ||
    !REQUESTED_FUNDING_SOURCES.includes(value.fundingSource as RequestedFundingSource)
  )
    throw new Error('Invalid requested payer')
  return Object.freeze({ fundingSource: value.fundingSource as RequestedFundingSource })
}
