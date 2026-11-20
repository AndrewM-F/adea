import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Badge } from '@adea-ai/ui/components/ui/badge'
import { createSignal, For, onSettled, Show } from 'solid-js'

import type { ServiceCli, ServiceClisService } from './platform'
import { ServiceRow } from './service-mark'

/**
 * Settings › Connections: the service command-line tools found on this computer (`gh`, `glab`,
 * `wrangler`…), which agents and terminals here can use as they are. Drawn only where the shell
 * found at least one.
 */
export function ServiceClisSection(props: { service: ServiceClisService }) {
  const [installed, setInstalled] = createSignal<readonly ServiceCli[]>([])
  onSettled(() => {
    void props.service.scan().then(setInstalled, () => setInstalled([]))
  })
  return (
    <Show when={installed().length > 0}>
      <SettingsSection title="Command-line tools" help="Found on this computer.">
        <For each={installed()}>
          {(cli) => (
            <ServiceRow serviceId={cli.id} name={cli.label}>
              <Badge variant="outline">{cli.command}</Badge>
            </ServiceRow>
          )}
        </For>
      </SettingsSection>
    </Show>
  )
}
