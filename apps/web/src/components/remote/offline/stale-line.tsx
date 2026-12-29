import { Show } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'

import { isOffline, offlineStatus, savedAtLabel } from '../../../lib/offline/status'
import { tryServer } from '../../../lib/remote-client'

/** Under the top bar while Octy is offline: how old the oldest thing shown is, and a way back. */
export function StaleLine() {
  return (
    <Show when={isOffline()}>
      <div class="text-muted-foreground flex items-center justify-center gap-1 px-4 text-xs">
        <p>
          Offline
          <Show when={offlineStatus().savedAt}>
            {(savedAt) => <> · as of {savedAtLabel(savedAt())}</>}
          </Show>
        </p>
        <Button variant="ghost" size="sm" touchTarget="comfortable" onClick={tryServer}>
          Retry
        </Button>
      </div>
    </Show>
  )
}
