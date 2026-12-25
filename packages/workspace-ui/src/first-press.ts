/**
 * A click handler for an answer whose row leaves the list. The second press of a double click lands
 * on the row that moved up under the pointer, so it is dropped; a keyboard press has no count.
 */
export const firstPress =
  (run: () => void) =>
  (event: MouseEvent): void => {
    if (event.detail <= 1) run()
  }
