/**
 * Waits for what a component shows or calls after its asynchronous work, polling every few
 * milliseconds and failing with the name of what never happened once the bound passes.
 */
export async function until(condition: () => boolean, what: string, withinMs = 2_000) {
  const deadline = performance.now() + withinMs
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/**
 * Resolves once the work already queued has run: promise reactions, and work they hand to a
 * zero-delay timer (TanStack Query notifies its observers that way). Each turn of the loop is one
 * macrotask, and every reaction queued before it runs first. For a negative check after work that
 * uses no real delays, this sees the final state where a fixed pause would only guess.
 */
export async function promisesSettled(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
