import './harness.css'
import { Toaster } from '@adea-ai/ui/components/ui/toast'
import { For } from 'solid-js'
import { render } from '@solidjs/web'
import { BackgroundWorkCard } from '../../../../packages/workspace-ui/src/background-work-card'
import type { AutomationsService } from '../../../../packages/workspace-ui/src/platform'

/**
 * One client's Background work cards for two agents, as the Automations tab draws them. The holds
 * live behind `/__background/<agent>`, which the spec answers from one authority for every client.
 * Nothing here is a real endpoint or credential.
 */

async function ask(agentId: string, init?: RequestInit) {
  let response: Response
  try {
    response = await fetch(`/__background/${agentId}`, init)
  } catch {
    throw new Error('pi_device_unavailable')
  }
  const body = await response.json()
  if (!response.ok) throw new Error(body.code)
  return body
}

const service = {
  background: (_workspace: string, agent: { id: string }) => ask(agent.id),
  setBackground: (_workspace: string, agent: { id: string }, state: string, revision: number) =>
    ask(agent.id, { method: 'POST', body: JSON.stringify({ state, revision }) }),
} as unknown as AutomationsService

render(
  () => (
    <main class="flex min-h-screen flex-col gap-4 bg-background p-4 text-foreground">
      <For each={['Octy', 'Scout']}>
        {(name) => (
          <div class="w-96" data-agent={name}>
            <BackgroundWorkCard
              service={service}
              workspaceId="fixture"
              agent={{ id: name.toLowerCase(), name: name, isWorkspaceLead: name === 'Octy' }}
            />
          </div>
        )}
      </For>
      <Toaster />
    </main>
  ),
  document.getElementById('harness-root')!
)
