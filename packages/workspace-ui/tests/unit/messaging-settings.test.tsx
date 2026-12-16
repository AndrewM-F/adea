// Settings › Connections › Messaging: Telegram connects a BotFather bot to the workspace's own Agents
// (the lead first, with no Agent choice when there is only one), and Slack and Discord say plainly
// that they are not available yet.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient, MessagingConnections } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MessagingSettingsSection } = await import('../../src/messaging-settings')
const { until } = await import('./until')

const mounted: (() => void)[] = []
afterEach(() => {
  for (const dispose of mounted.splice(0)) dispose()
  document.body.innerHTML = ''
})
afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const octy: AgentSummary = {
  createdAt: '2026-12-16T00:00:00.000Z',
  id: 'agent-octy',
  lifecycleState: 'active',
  name: 'Octy',
  presentationMetadata: {},
  profile: { id: 'octy', state: 'available', version: '1' },
  runsLeadTurns: true,
  keepsMemory: true,
  isWorkspaceLead: true,
  updatedAt: '2026-12-16T00:00:00.000Z',
  workspaceId: 'workspace-1',
}
const linked: AgentSummary = {
  ...octy,
  id: 'agent-grok',
  name: 'Research Bot',
  isWorkspaceLead: false,
  external: { provider: 'grok_bot', state: 'linked', webhookSet: true, sharedContext: true },
}

const notUsed = async () => {
  throw new Error('unused')
}

function fakeClient(state: MessagingConnections | undefined) {
  const listed: string[] = []
  const client = {
    listAgents: async () => [linked, octy],
    messagingConnections: () =>
      state && {
        list: async (agentId: string) => {
          listed.push(agentId)
          return state
        },
        connect: notUsed,
        configure: notUsed,
        revoke: notUsed,
      },
  } as unknown as AgentHqApiClient
  return { client, listed }
}

function mount(client: AgentHqApiClient) {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(
    render(() => <MessagingSettingsSection client={client} workspaceId="workspace-1" />, root)
  )
  return root
}

const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)

describe('Messaging in Settings › Connections', () => {
  test('lists Telegram, Slack and Discord, and opens the BotFather steps for the lead', async () => {
    const { client, listed } = fakeClient({
      bindings: [],
      unsupported: [],
      telegramAvailable: true,
    })
    const root = mount(client)
    await until(() => button(root, 'Connect')?.disabled === false)
    expect(root.textContent).toContain('Telegram')
    expect(root.textContent).toContain('Slack')
    expect(root.textContent).toContain('Discord')
    expect(root.textContent?.match(/Not available yet/gu)?.length).toBe(2)
    // Only the workspace's own Agents can take a chat app.
    expect(listed).toEqual(['agent-octy'])
    button(root, 'Connect')!.click()
    await until(() => document.querySelector('[data-telegram-steps]') !== null)
    expect(document.body.textContent).toContain('Message Octy from a private Telegram chat.')
    expect(document.body.textContent).toContain('/newbot')
    expect(document.body.textContent).toContain('/setjoingroups')
    // One Agent: no Agent choice to make.
    expect(document.querySelector('select')).toBeNull()
  })

  test('says what Telegram needs when the Pi host here cannot take it', async () => {
    const { client } = fakeClient({ bindings: [], unsupported: [], telegramAvailable: false })
    const root = mount(client)
    await until(() => root.textContent?.includes('Needs Octy’s Pi host') ?? false)
    expect(button(root, 'Connect')?.disabled).toBe(true)
  })

  test('a browser without Adea Desktop shows the rows but nothing to connect', async () => {
    const { client } = fakeClient(undefined)
    const root = mount(client)
    await until(() => root.textContent?.includes('Needs Adea Desktop') ?? false)
    expect(button(root, 'Connect')?.disabled).toBe(true)
  })

  test('a connected bot reads as who it talks to, with Manage', async () => {
    const { client } = fakeClient({
      bindings: [
        {
          id: 'binding-1',
          provider: 'telegram',
          username: 'octy_home_bot',
          paired: true,
          read: true,
          post: true,
          provedAt: 1,
          activity: 'ready',
        },
      ],
      unsupported: [],
      telegramAvailable: true,
    })
    const root = mount(client)
    await until(() => root.textContent?.includes('@octy_home_bot talks to Octy.') ?? false)
    expect(button(root, 'Manage')).toBeDefined()
  })
})
