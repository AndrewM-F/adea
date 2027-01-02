/*
 * Connect your apps: agents the person already has with a provider, and the chat apps ADEA's own
 * agents can be reached from. Both open the dialogs the Agents page and Settings use.
 */
import type { AgentHqApiClient } from '@adea-ai/api-client'
import { LoadingSkeleton } from '@adea-ai/app-ui/components/loading-skeleton'
import { lazy } from '@adea-ai/app-ui/lib/lazy-surface'
import type { AgentSummary } from '@adea-ai/types'
import { SettingsSection } from '@adea-ai/ui/components/composites/settings'
import { Button } from '@adea-ai/ui/components/ui/button'
import { StatusChip } from '@adea-ai/ui/components/ui/status-chip'
import { createSignal, For, Loading, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'

import type { ExternalAgentService } from '../external-agent-connect'
import { EXTERNAL_PROVIDERS } from '../external-agent-labels'
import { MessagingSettingsSection } from '../messaging-settings'
import { ServiceRow } from '../service-mark'

const ExternalAgentConnectDialog = lazy(
  () =>
    import('../external-agent-connect').then((module) => ({
      default: module.ExternalAgentConnectDialog,
    })),
  { dismiss: (props) => props.onClose() }
)

type Provider = NonNullable<AgentSummary['external']>['provider']
const LINKABLE = EXTERNAL_PROVIDERS.flatMap(({ provider, name }) =>
  provider ? [{ provider, name }] : []
)

export type AgentSetupApps = Readonly<{
  client: AgentHqApiClient
  workspaceId: string
  agents: readonly AgentSummary[]
  /** Left out where this window can't link an agent. */
  externalAgents?: ExternalAgentService | undefined
  onAgentsChanged: () => void
  onOpenChat: (agentId: string) => void
}>

export function AppsStage(props: {
  apps: AgentSetupApps
  /** Chat apps are answered by this computer's Pi Roam: once it runs they are read again. */
  running: boolean
}): JSX.Element {
  const [connecting, setConnecting] = createSignal<
    Readonly<{ provider: Provider; waiting?: AgentSummary }> | undefined
  >()
  const linked = (provider: Provider, state: 'pending' | 'ready') =>
    props.apps.agents.find(
      ({ external }) => external?.provider === provider && external.state === state
    )
  return (
    // A settings section has an edge of its own: out by it, so that its rows line up with the title.
    <div class="-m-5 flex flex-col" data-onboarding-apps>
      <Show when={props.apps.externalAgents}>
        <SettingsSection title="Your other agents" help="Chat with them beside Octy.">
          <For each={LINKABLE}>
            {({ provider, name }) => (
              <ServiceRow
                serviceId={provider}
                name={name}
                mark={
                  <span
                    data-external-agent-mark={provider}
                    class="inline-block size-4 bg-current"
                  />
                }
              >
                <Show
                  when={!linked(provider, 'ready')}
                  fallback={<StatusChip tone="success" label="Connected" />}
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={`${linked(provider, 'pending') ? 'Finish setup of' : 'Connect'} ${name}`}
                    onClick={() => {
                      const waiting = linked(provider, 'pending')
                      setConnecting({ provider, ...(waiting ? { waiting } : {}) })
                    }}
                  >
                    {linked(provider, 'pending') ? 'Finish setup' : 'Connect'}
                  </Button>
                </Show>
              </ServiceRow>
            )}
          </For>
        </SettingsSection>
      </Show>
      <Show
        when={props.running}
        fallback={
          <div class="p-5">
            <LoadingSkeleton label="Waiting for your agents" count={3} />
          </div>
        }
      >
        <MessagingSettingsSection client={props.apps.client} workspaceId={props.apps.workspaceId} />
      </Show>
      <Show when={connecting() && props.apps.externalAgents}>
        {(service) => (
          <Loading fallback={null}>
            <ExternalAgentConnectDialog
              open
              service={service()}
              provider={connecting()!.provider}
              waiting={connecting()!.waiting}
              onClose={() => {
                setConnecting(undefined)
                props.apps.onAgentsChanged()
              }}
              onConnected={() => props.apps.onAgentsChanged()}
              onOpenChat={(agentId) => props.apps.onOpenChat(agentId)}
            />
          </Loading>
        )}
      </Show>
    </div>
  )
}
