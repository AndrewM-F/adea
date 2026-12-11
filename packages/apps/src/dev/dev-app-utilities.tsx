import { useAppHost } from '@adea-ai/app-sdk/host'
import { SharedDevUtilityHost } from '@adea-ai/dev-view/utility-host'
import { Show } from 'solid-js'

import '../services'

/** The Dev app's right utilities: the shared Dev utility host (history, files, browser, ...). */
export function DevUtilitiesView() {
  const host = useAppHost()
  return (
    <Show when={host.services.devWorkspace?.utilities}>
      {(utilities) => (
        <SharedDevUtilityHost
          owner={utilities().owner}
          restoreFocusRef={utilities().restoreFocusRef}
          onOpenSession={utilities().onOpenSession}
        />
      )}
    </Show>
  )
}
