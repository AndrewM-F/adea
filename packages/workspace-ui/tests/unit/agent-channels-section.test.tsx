// Customize <agent> › Channels: Telegram, Slack and Discord each pair, show Ready only after a
// verified round trip, and disconnect on their own.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type {
  MessagingConnection,
  MessagingConnections,
  MessagingConnectionsService,
  MessagingCredentials,
} from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { AgentChannelsSection, channelLine, messagingConnectionReady } =
  await import('../../src/agent-channels-section')
const { promisesSettled, until } = await import('./until')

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

const telegram: MessagingConnection = {
  id: 'binding-telegram',
  provider: 'telegram',
  username: 'octy_home_bot',
  read: true,
  post: true,
  paired: true,
  provedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
  activity: 'ready',
}

function fakeService(initial: readonly MessagingConnection[]) {
  let bindings = [...initial]
  const calls: string[] = []
  const paired: MessagingCredentials[] = []
  const service: MessagingConnectionsService = {
    list: async (): Promise<MessagingConnections> => ({
      bindings,
      unsupported: [],
      telegramAvailable: true,
      available: { telegram: true, slack: true, discord: true },
    }),
    connect: async () => {
      throw new Error('unused')
    },
    pair: async (_agentId, credentials) => {
      paired.push(credentials)
      bindings = [
        ...bindings,
        {
          id: 'binding-discord',
          provider: 'discord',
          username: 'octy',
          read: true,
          post: true,
          paired: false,
          provedAt: null,
          activity: 'waiting_for_pairing',
        },
      ]
      return { id: 'binding-discord', code: 'pair-code-123', link: 'https://discord.com/users/1' }
    },
    configure: async () => {},
    revoke: async (_agentId, id) => {
      calls.push(`revoke:${id}`)
      bindings = bindings.filter((row) => row.id !== id)
    },
  }
  return { service, calls, paired }
}

function mount(service: MessagingConnectionsService) {
  const root = document.createElement('div')
  document.body.append(root)
  mounted.push(render(() => <AgentChannelsSection agent={octy} service={service} />, root))
  return root
}

const row = (root: ParentNode, provider: string) =>
  root.querySelector(`[data-channel="${provider}"]`) as HTMLElement
const buttonIn = (root: ParentNode, label: string) =>
  [...root.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)

describe('Customize › Channels', () => {
  test('shows Telegram Ready with Disconnect, and Slack and Discord ready to connect', async () => {
    const { service } = fakeService([telegram])
    const root = mount(service)
    await until(() => row(root, 'telegram')?.textContent?.includes('Ready') ?? false)
    expect(root.textContent).toContain('Channels · talk to Octy outside ADEA')
    expect(row(root, 'telegram').textContent).toContain('@octy_home_bot · tested 2 days ago')
    expect(buttonIn(row(root, 'telegram'), 'Disconnect')).toBeDefined()
    expect(row(root, 'slack').textContent).toContain('Not connected')
    expect(buttonIn(row(root, 'slack'), 'Connect')?.disabled).toBe(false)
    expect(buttonIn(row(root, 'discord'), 'Connect')?.disabled).toBe(false)
  })

  test('channels that could not be read offer another try', async () => {
    const { service } = fakeService([telegram])
    let refuse = true
    const root = mount({
      ...service,
      list: async (agentId) => {
        if (refuse) throw new Error('offline')
        return service.list(agentId)
      },
    })
    await until(() => buttonIn(root, 'Try again') !== undefined, 'the retry')
    expect(root.textContent).not.toContain('Checking…')
    refuse = false
    buttonIn(root, 'Try again')!.focus()
    buttonIn(root, 'Try again')!.click()
    await until(() => row(root, 'telegram')?.textContent?.includes('Ready') ?? false, 'listed')
    // Try again went away with focus on it: the channels take it.
    await until(() => root.contains(document.activeElement), 'focus')
  })

  test('pairs Discord with a code, and never reads Ready before a verified reply', async () => {
    const { service, paired } = fakeService([telegram])
    const root = mount(service)
    await until(() => buttonIn(row(root, 'discord'), 'Connect')?.disabled === false)
    buttonIn(row(root, 'discord'), 'Connect')!.click()
    await until(() => document.querySelector('[data-discord-steps]') !== null)
    expect(document.body.textContent).toContain('Public Bot')
    const input = document.querySelector('input[name="token"]') as HTMLInputElement
    input.value = 'bot-token'
    ;(input.form as HTMLFormElement).requestSubmit()
    await until(() => document.querySelector('[data-pairing-code]') !== null)
    expect(paired).toEqual([{ provider: 'discord', token: 'bot-token' }])
    expect(document.querySelector('[data-pairing-code]')!.textContent).toContain('pair-code-123')
    expect(
      [...document.querySelectorAll('a')].some((a) => a.textContent?.trim() === 'Open Discord')
    ).toBe(true)
    // Closing the dialog reloads the section: paired but unproven reads as Manage, not Ready.
    ;(
      document.querySelector(
        '[data-slot="dialog-close"], button[aria-label="Close"]'
      ) as HTMLElement | null
    )?.click()
    await until(() => buttonIn(row(root, 'discord'), 'Manage') !== undefined, 'Manage', 4000)
    expect(row(root, 'discord').textContent).not.toContain('Ready')
  })

  test('disconnecting one provider leaves the others alone', async () => {
    const slack: MessagingConnection = {
      ...telegram,
      id: 'binding-slack',
      provider: 'slack',
      username: 'octy',
      team: 'Adea',
    }
    const { service, calls } = fakeService([telegram, slack])
    const root = mount(service)
    await until(() => row(root, 'slack')?.textContent?.includes('Ready') ?? false)
    expect(row(root, 'slack').textContent).toContain('@octy · Adea')
    const disconnect = buttonIn(row(root, 'slack'), 'Disconnect')!
    expect(disconnect.getAttribute('aria-label')).toBe('Disconnect Slack')
    disconnect.focus()
    disconnect.click()
    await until(() => row(root, 'slack').textContent?.includes('Not connected') ?? false)
    expect(calls).toEqual(['revoke:binding-slack'])
    // Disconnect is gone: focus is on the same row's Connect.
    await until(
      () => document.activeElement?.getAttribute('aria-label') === 'Connect Slack',
      'focus on Connect'
    )
    expect(row(root, 'telegram').textContent).toContain('Ready')
  })

  test('Disconnect stays off until the channel is shown as gone', async () => {
    const { service, calls } = fakeService([telegram])
    let hold: Promise<void> | undefined
    const root = mount({
      ...service,
      list: async (agentId) => {
        await hold
        return service.list(agentId)
      },
    })
    await until(() => row(root, 'telegram')?.textContent?.includes('Ready') ?? false)
    const reading = Promise.withResolvers<void>()
    hold = reading.promise
    buttonIn(row(root, 'telegram'), 'Disconnect')!.click()
    await until(() => calls.length === 1)
    await promisesSettled()
    // A second press would disconnect a channel that is already gone, and say it failed.
    expect(buttonIn(row(root, 'telegram'), 'Disconnect')?.disabled).toBe(true)
    reading.resolve()
    await until(() => row(root, 'telegram').textContent?.includes('Not connected') ?? false)
  })

  test('Ready needs a proven round trip that is still reading and replying', () => {
    expect(messagingConnectionReady(telegram)).toBe(true)
    expect(messagingConnectionReady({ ...telegram, provedAt: null })).toBe(false)
    expect(messagingConnectionReady({ ...telegram, post: false, activity: 'paused' })).toBe(false)
    expect(messagingConnectionReady({ ...telegram, activity: 'delivery_uncertain' })).toBe(false)
    expect(channelLine('slack', undefined, false)).toBe('Needs Octy’s Pi host on this computer')
    expect(channelLine('discord', undefined, false, Date.now(), true)).toBe(
      'Not supported on this computer yet'
    )
    expect(channelLine('discord', undefined, true, Date.now(), true)).toBe('Not connected')
    expect(
      channelLine(
        'discord',
        { ...telegram, provider: 'discord', activity: 'public_bot', provedAt: null },
        true
      )
    ).toBe('@octy_home_bot · Turn off Public Bot in the Discord Developer Portal.')
  })
})
