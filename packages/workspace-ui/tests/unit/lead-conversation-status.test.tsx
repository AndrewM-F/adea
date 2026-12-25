// The Agent's status in its own conversation's header, beside a composer that already says why no
// model can run. The header read only the saved profile, so it stayed a green "Configured" while
// every message came back "Setup blocked".
import { afterAll, afterEach, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentSummary, ChannelSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { QueryClient, QueryClientProvider } = await import('@tanstack/solid-query')
const { ConversationSurface } = await import('../../src/conversation-surface')
const { until } = await import('./until')

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const noop = () => undefined
const settled = async () => undefined
const WORKSPACE = 'w-lead-status'

const lead = {
  id: 'agent-lead',
  workspaceId: WORKSPACE,
  name: 'Octy',
  lifecycleState: 'active',
  isWorkspaceLead: true,
  profile: { id: 'p', state: 'available', version: '1' },
} as unknown as AgentSummary
const channel = {
  createdAt: '2026-11-27T21:00:00.000Z',
  id: 'c-lead',
  kind: 'direct_agent',
  agentId: lead.id,
  lifecycleState: 'active',
  participants: [],
  title: 'Octy',
  updatedAt: '2026-11-27T21:00:00.000Z',
  version: 1,
  visibility: 'private',
  workspaceId: WORKSPACE,
} as unknown as ChannelSummary

function mount(ready: boolean) {
  const client = {
    listMessages: async () => ({ messages: [] }),
    getChannelLeadTurn: async () => ({ leadTurn: null }),
    getModelSelectionFunding: async () => ({ funding: { state: 'unavailable' } }),
    listProviderKeys: async () => ({ canManage: false, connections: [] }),
    listModelConnections: async () => ({
      availability: 'available',
      canManage: true,
      target: {
        location: 'local_device',
        harness: 'pi_durable',
        harnessVersion: '1.0.0',
        providerBinding: 'pi_durable_models',
      },
      connections: ready
        ? [
            {
              connectionRef: `mconn_${'1'.repeat(32)}`,
              revision: 1,
              provider: 'anthropic',
              accountRef: 'account-1',
              authKind: 'api_key',
              fundingSource: 'byo_api',
              status: 'active',
              models: [
                {
                  providerModel: 'model-1',
                  readiness: { ready: true, reasonCode: 'READY', remedy: null },
                  thinkingLevels: [],
                },
              ],
            },
          ]
        : [],
    }),
    getWorkspaceModelDefaults: async () => ({
      availability: 'available',
      canManage: true,
      defaults: { revision: 1 },
    }),
    localAgentPort: () => undefined,
  }
  const root = document.createElement('div')
  document.body.append(root)
  dispose = render(
    () => (
      <QueryClientProvider client={new QueryClient()}>
        <ConversationSurface
          agents={[lead]}
          artifacts={[]}
          channel={channel}
          client={client as never}
          draft=""
          onDraftChange={noop}
          onOpenDetails={noop}
          onOpenSearch={noop}
          onOpenTask={noop}
          onMarkRead={settled}
          onMarkThreadRead={settled}
          onMarkThreadUnread={settled}
          onThreadDraftChange={noop}
          onThreadChange={noop}
          searchTargetMessageId={null}
          tasks={[]}
          threadDraft=""
          threadRootMessageId={null}
          workspaceId={WORKSPACE}
        />
      </QueryClientProvider>
    ),
    root
  )
}

const text = () => document.body.textContent ?? ''

test('the header says Needs setup while no model can run the conversation', async () => {
  mount(false)
  await until(() => text().includes('Octy needs a provider API key.'), 'the composer line')
  await until(() => text().includes('Needs setup'), 'the header status')
  expect(text()).not.toContain('Configured')
})

test('the header says Configured once a model can run', async () => {
  mount(true)
  await until(() => text().includes('Model 1'), 'the ready model')
  expect(text()).toContain('Configured')
  expect(text()).not.toContain('Needs setup')
})
