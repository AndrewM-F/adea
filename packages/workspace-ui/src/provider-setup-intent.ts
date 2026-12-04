// "Add provider key" from a surface that has no model (the Agent view's model line, its pickers)
// opens Settings › Providers. Landing on the pane alone left the person looking for where to add
// it, so the open also asks the pane to start the Add provider flow. The pane is lazy, so the ask
// waits here until the pane mounts and takes it.
import { createSignal } from 'solid-js'

const [pending, setPending] = createSignal(false)

/** Asks Settings › Providers to open its Add provider dialog when it next shows. */
export function requestAddProvider(): void {
  setPending(true)
}

/** Whether an Add provider ask is waiting. Reactive. */
export function addProviderRequested(): boolean {
  return pending()
}

/** Takes the waiting ask: true once per ask. */
export function takeAddProviderRequest(): boolean {
  if (!pending()) return false
  setPending(false)
  return true
}
