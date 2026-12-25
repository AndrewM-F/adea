import { jest } from 'bun:test'

/** One pause of `ms`: on the test's fake clock when it runs one, on the real clock otherwise. */
export async function pause(ms: number): Promise<void> {
  if (jest.isFakeTimers()) await jest.advanceTimersByTimeAsync(ms)
  else await new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Waits for what a component shows or calls after its asynchronous work, polling every few
 * milliseconds and failing with the name of what never happened once the bound passes.
 */
export async function until(condition: () => boolean, what: string, withinMs = 2_000) {
  const deadline = performance.now() + withinMs
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await pause(5)
  }
}

/**
 * Resolves once the work already queued has run: promise reactions, and work they hand to a
 * zero-delay timer (TanStack Query notifies its observers that way). Each turn of the loop is one
 * macrotask, and every reaction queued before it runs first. For a negative check after work that
 * uses no real delays, this sees the final state where a fixed pause would only guess.
 */
export async function promisesSettled(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) await pause(0)
}

/**
 * Loads the modules the Dev sidebar imports when it first needs them (its dialogs, menus and
 * runtime calls). A test that then acts on the sidebar waits only for the sidebar's own work, not
 * for how long the disk and the transform take on a busy machine.
 */
export async function sidebarChunksLoaded(): Promise<void> {
  await Promise.all([
    import('../src/execution/sandbox-session'),
    import('../src/gitbutler/client'),
    import('../src/gitbutler/consent-card'),
    import('../src/groups/session-groups-client'),
    import('../src/groups/session-groups-section'),
    import('../src/harness-mark-more'),
    import('../src/peers/peer-session-controller'),
    import('../src/plugin-icons-more'),
    import('../src/prerequisites'),
    import('../src/project-actions/project-actions-dialog'),
    import('../src/sidebar/add-folder-dialog'),
    import('../src/sidebar/dev-nav-actions'),
    import('../src/sidebar/dev-nav-dialogs'),
    import('../src/sidebar/placement-dialog'),
    import('../src/sidebar/project-picker'),
    import('../src/sidebar/repo-registry-panel'),
    import('../src/sidebar/runtime-actions'),
    import('../src/sleep/sleep-actions'),
    import('../src/task-folders/task-folders-dialog'),
    import('../src/terminal/open-terminal'),
    import('../src/terminal/selected-terminal'),
  ])
}
