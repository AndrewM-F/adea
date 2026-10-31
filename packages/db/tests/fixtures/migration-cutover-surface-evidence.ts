/**
 * The positive control for the client surfaces a cutover must not change.
 *
 * The authorized member's history read is the surface that proves the comparison
 * is not vacuous: a denied read is not an empty result, and only the exact
 * messages the fixture seeded can satisfy the control. The check is pure so it
 * can be exercised without a database.
 */

/** One surface projection: a real list, or the explicit denial sentinel. */
export type SurfaceHistoryMessages = readonly string[] | 'denied'

export type AuthorizedMemberHistorySurface = Readonly<{
  historyMessages: SurfaceHistoryMessages
}>

/**
 * Require the authorized member's history to return exactly the seeded messages.
 *
 * A denial is rejected first and by name: the sentinel is a string, so a
 * length check alone would count it as six results. An unavailable read and an
 * explicit denial stay different values, and neither satisfies this control.
 */
export function assertAuthorizedMemberHistory(
  surface: AuthorizedMemberHistorySurface,
  expectedMessageIds: readonly string[]
): void {
  if (surface.historyMessages === 'denied') {
    throw new Error('the authorized member history was denied; the positive control cannot hold')
  }
  const expected = [...expectedMessageIds].toSorted()
  const observed = [...surface.historyMessages].toSorted()
  if (observed.length !== expected.length || observed.some((id, index) => id !== expected[index])) {
    throw new Error(
      'the authorized member history did not return exactly the seeded fixture messages'
    )
  }
}
