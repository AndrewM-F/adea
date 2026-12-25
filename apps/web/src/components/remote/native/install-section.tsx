import { Match, Show, Switch } from 'solid-js'
import { Button } from '@adea-ai/ui/components/ui/button'

import { currentInstallChoice, promptInstall } from '../../../lib/install'
import { RemoteSection } from '../shell/remote-page'

/** Puts Octy on the home screen. Gone once it is installed, or where the browser cannot. */
export function InstallSection() {
  return (
    <Show when={currentInstallChoice()}>
      {(choice) => (
        <RemoteSection title="App">
          <Switch>
            <Match when={choice() === 'prompt'}>
              <Button
                variant="outline"
                class="w-full md:w-auto"
                onClick={() => void promptInstall()}
              >
                Install Octy
              </Button>
            </Match>
            <Match when={choice() === 'ios'}>
              <p class="text-sm">
                To install Octy, tap Share in your browser, then Add to Home Screen.
              </p>
            </Match>
          </Switch>
        </RemoteSection>
      )}
    </Show>
  )
}
