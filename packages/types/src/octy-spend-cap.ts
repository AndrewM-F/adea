// The workspace spend cap the Pi host enforces (Settings › Octy › Who pays): the presets a person
// may pick, and the one a workspace runs with until someone picks another. The desktop shell keeps
// the choice and hands it to the host; the window only offers these.

/** The caps a person may pick, in dollars, lowest first. */
export const OCTY_SPEND_CAP_PRESETS_USD = ['25', '50', '100', '250', '500'] as const

export type OctySpendCapUsd = (typeof OCTY_SPEND_CAP_PRESETS_USD)[number]

/** The cap a workspace runs with until someone picks another. */
export const OCTY_DEFAULT_SPEND_CAP_USD: OctySpendCapUsd = '50'

/** The spend alert is raised at this share of the cap: $10 of $25, $20 of $50. */
export const OCTY_SPEND_ALERT_SHARE = 0.4

export const isOctySpendCap = (value: unknown): value is OctySpendCapUsd =>
  typeof value === 'string' && (OCTY_SPEND_CAP_PRESETS_USD as readonly string[]).includes(value)
