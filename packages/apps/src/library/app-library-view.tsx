import { useAppHost } from '@adea-ai/app-sdk/host'
import { AppLibraryPage } from '@adea-ai/workspace-ui/app-library-page'
import { Show } from 'solid-js'

import '../services'

/** The App Library page over the shell's rail preferences; Open opens the app through the host. */
export function AppLibraryView() {
  const host = useAppHost()
  return (
    <Show when={host.services.appLibrary}>
      {(library) => <AppLibraryPage {...library()} onOpen={(id) => host.openApp(id)} />}
    </Show>
  )
}
