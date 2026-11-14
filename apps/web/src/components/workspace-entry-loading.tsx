/**
 * The placeholder a workspace entry shows while its chunk loads. It keeps the
 * workspace frame and an `aria-busy` region on screen, so a deferred import
 * never leaves the window blank.
 */
export function WorkspaceEntryLoading() {
  return (
    <main class="conventional-workspace conventional-workspace--loading" aria-busy="true">
      <p>Opening workspace…</p>
    </main>
  )
}
