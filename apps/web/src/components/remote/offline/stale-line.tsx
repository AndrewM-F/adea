import { Show } from 'solid-js'

import { offlineStatus, savedAtLabel } from '../../../lib/offline/status'

/** Under the top bar while a page shows kept data: how old it is, for as long as it is shown. */
export function StaleLine() {
  return (
    <Show when={offlineStatus().offline ? offlineStatus().savedAt : undefined}>
      {(savedAt) => (
        <p class="text-muted-foreground px-4 py-1 text-center text-xs">
          Offline · as of {savedAtLabel(savedAt())}
        </p>
      )}
    </Show>
  )
}
