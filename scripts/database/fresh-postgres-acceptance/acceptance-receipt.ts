// The receipt of a focused acceptance journey.
//
// The dedicated lane runs the focused journey and must be able to tell a real
// run from a result that executed no journey at all. A pass count alone cannot
// do that, because the offline regressions of the focused file always run and
// would be counted. The journey prints its own receipt, and the lane requires
// it, so a zero-journey result is rejected instead of accepted.

import type { EvidenceClass } from './evidence.ts'
import type { CheckoutProvenance } from './provenance.ts'

/** The prefix the focused journey prints its receipt with. */
export const JOURNEY_RECEIPT_PREFIX = 'DESKTOP_PRINCIPAL_JOURNEY '

/**
 * The receipt a focused journey printed.
 *
 * The status is unknown until the lane checks it, and every other field the
 * journey measured is carried without being interpreted here.
 */
export type JourneyReceipt = {
  readonly status?: unknown
  readonly [field: string]: unknown
}

/** The receipt the fresh-account acceptance lane publishes. */
export type AcceptanceReceipt = {
  readonly status: 'passed'
  readonly migrations: number
  readonly verificationRequired: true
  // The class of this run's own evidence.
  readonly evidence: EvidenceClass
  // The kind of proof this receipt is, and the database it ran against.
  readonly proofKind: 'fresh-schema-acceptance'
  readonly postgres: 'disposable-instance'
  // The checkout the run tested and the checkout the code came from.
  readonly checkout: CheckoutProvenance
  readonly module: CheckoutProvenance
  /**
   * The counts the focused journey measured. The lane carries them through
   * unchanged and does not read them, so they stay unvalidated here rather
   * than being asserted into a shape the journey never promised.
   */
  readonly desktopPrincipal?: unknown
}

/** The values the lane states when it builds its receipt. */
export type AcceptanceReceiptInput = {
  readonly migrations: number
  // The evidence class is stated by the caller, because the caller knows what
  // it ran.
  readonly evidence: EvidenceClass
  readonly checkout: CheckoutProvenance
  readonly module: CheckoutProvenance
  readonly desktopPrincipal?: unknown
}

/** True when the value is a JSON object, which is what a receipt line holds. */
function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The last line of the output that starts with the prefix, if there is one. */
function lastLineStartingWith(output: string, prefix: string): string | undefined {
  const lines = output.split('\n')
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (line.startsWith(prefix)) return line
  }
  return undefined
}

/** The receipt the focused journey printed, or null when it printed none. */
export function parseJourneyReceipt(output: string | undefined): JourneyReceipt | null {
  const line = lastLineStartingWith(String(output ?? ''), JOURNEY_RECEIPT_PREFIX)
  if (!line) return null
  try {
    const parsed: unknown = JSON.parse(line.slice(JOURNEY_RECEIPT_PREFIX.length))
    return isJsonObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** The number of skipped tests the run reported. */
export function countSkippedTests(output: string | undefined): number {
  const match = /\b(\d+)\s+skip\b/.exec(String(output ?? ''))
  return match ? Number(match[1]) : 0
}

/**
 * Requires the focused journey to have executed: nothing was skipped, and the
 * journey printed a receipt that says it passed.
 *
 * Throws when the journey did not run, when it was skipped, or when its receipt
 * is missing or does not say it passed.
 */
export function assertFocusedJourneyPassed(output: string | undefined): JourneyReceipt {
  const skipped = countSkippedTests(output)
  if (skipped > 0) {
    throw new Error(`the focused acceptance journey skipped ${skipped} test(s)`)
  }
  const receipt = parseJourneyReceipt(output)
  if (!receipt) {
    throw new Error('the focused acceptance journey produced no receipt')
  }
  if (receipt.status !== 'passed') {
    throw new Error('the focused acceptance journey did not pass')
  }
  return receipt
}

/**
 * Builds the receipt of the fresh-account acceptance lane.
 *
 * The builder is exported so the receipt the lane publishes and the receipt
 * the recovery procedure consumes are built by the same code, and a test can
 * check that one satisfies the other.
 *
 * The evidence class is stated by the caller, because the caller knows what
 * it ran. The provenance names the tree the run tested and the tree the code
 * came from.
 */
export function buildAcceptanceReceipt(input: AcceptanceReceiptInput): AcceptanceReceipt {
  return {
    status: 'passed',
    migrations: input.migrations,
    verificationRequired: true,
    // The class of this run's own evidence. A run that proves against a
    // disposable instance and the real provider is `local-disposable`; it is
    // not a CI result and not a live one, and it may not be recorded as
    // either.
    evidence: input.evidence,
    // The kind of proof this receipt is, and the database it ran against. The
    // recovery procedure reads both, and refuses a receipt of another kind.
    proofKind: 'fresh-schema-acceptance',
    postgres: 'disposable-instance',
    // The receipt names the commit, the cleanliness and the source of the tree
    // the run tested and of the tree the code came from, so the artifact can
    // be reproduced and a result cannot be labelled with a foreign commit.
    checkout: input.checkout,
    module: input.module,
    ...(input.desktopPrincipal ? { desktopPrincipal: input.desktopPrincipal } : {}),
  }
}
