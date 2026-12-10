import { LoadingBar } from '@adea-ai/ui/components/ui/progress'

/**
 * The placeholder a workspace entry shows while its chunk loads: the empty
 * workspace frame with a loading bar along its top edge, inside an `aria-busy`
 * region, so a deferred import never leaves the window blank. The bar waits
 * 200 ms before it fades in, so a quick load shows only the frame.
 */
export function WorkspaceEntryLoading() {
  return (
    <main class="conventional-workspace conventional-workspace--loading" aria-busy="true">
      <LoadingBar label="Opening workspace" />
    </main>
  )
}
