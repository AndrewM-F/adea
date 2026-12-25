// The workspace spend cap the Pi host enforces (Settings › Octy › Who pays). There is none until a
// person picks one of the presets: people use as much of any model as they want. The desktop shell
// keeps the choice and hands it to the host; the window only offers these.

/** The caps a person may pick, in dollars, lowest first. */
export const OCTY_SPEND_CAP_PRESETS_USD = ['25', '50', '100', '250', '500'] as const

/** No cap: nothing stops for what it costs. What it costs is still counted. */
export const OCTY_NO_SPEND_CAP = 'none'

export type OctySpendCapUsd = (typeof OCTY_SPEND_CAP_PRESETS_USD)[number] | typeof OCTY_NO_SPEND_CAP

/** What a workspace runs with until someone picks a cap. */
export const OCTY_DEFAULT_SPEND_CAP_USD: OctySpendCapUsd = 'none'

/**
 * What the pinned Pi host and Roam bridge are told when there is no cap: both need a number, and
 * this is the largest the bridge takes. No screen shows it (`hasSpendCap`).
 */
export const OCTY_UNCAPPED_USD = 1_000_000

/** Whether an amount the host or the bridge runs with is a cap someone picked. */
export const hasSpendCap = (capUsd: number): boolean => capUsd < OCTY_UNCAPPED_USD

/** A choice as the amount in dollars that the host and the bridge run with. */
export const spendCapAmount = (choice: OctySpendCapUsd): number =>
  choice === OCTY_NO_SPEND_CAP ? OCTY_UNCAPPED_USD : Number(choice)

/** The spend alert is raised at this share of the cap: $10 of $25, $20 of $50. */
export const OCTY_SPEND_ALERT_SHARE = 0.4

export const isOctySpendCap = (value: unknown): value is OctySpendCapUsd =>
  value === OCTY_NO_SPEND_CAP ||
  (typeof value === 'string' && (OCTY_SPEND_CAP_PRESETS_USD as readonly string[]).includes(value))
