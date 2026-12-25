// Settings › Connections › Messaging: Telegram, Slack and Discord each connect a bot the person
// made to the workspace's own Agents (the lead first, with no Agent choice when there is only one),
// through one shared gateway; one provider being unavailable never holds back another.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import type { AgentHqApiClient, MessagingConnections } from '@adea-ai/api-client'
import type { AgentSummary } from '@adea-ai/types'

GlobalRegistrator.register()

const { render } = await import('@solidjs/web')
const { MessagingSettingsSection } = await import('../../src/messaging-settings')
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

function fakeClient(state: MessagingConnections | undefined, canPair = false) {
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
        ...(canPair ? { pair: notUsed } : {}),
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

const token = () => document.querySelector<HTMLInputElement>('input[name="token"]')
const status = () => document.querySelector('section [aria-live="polite"]')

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
    // An older host reports no Slack or Discord availability: those rows stay disabled.
    expect(root.textContent?.match(/Needs Octy’s Pi host/gu)?.length).toBe(2)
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

  test('Slack and Discord connect on their own, with their own steps', async () => {
    const { client } = fakeClient(
      {
        bindings: [],
        unsupported: [],
        telegramAvailable: false,
        available: { telegram: false, slack: true, discord: true },
      },
      true
    )
    const root = mount(client)
    const connects = () =>
      [...root.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Connect')
    await until(
      () => connects().filter((b) => !b.disabled).length === 2,
      'Slack and Discord to be connectable'
    )
    expect(connects().map((b) => b.disabled)).toEqual([true, false, false])
    connects()[1]!.click()
    await until(() => document.querySelector('[data-slack-steps]') !== null)
    expect(document.body.textContent).toContain('Message Octy from a direct message on Slack.')
    // Slack's own page opens with every setting the gateway needs already filled in.
    const create = document.querySelector<HTMLAnchorElement>('[data-slack-steps] a')!
    const url = new URL(create.href)
    expect(url.origin + url.pathname).toBe('https://api.slack.com/apps')
    const manifest = JSON.parse(url.searchParams.get('manifest_json')!)
    expect(manifest.oauth_config.scopes).toEqual({ bot: ['chat:write', 'im:history'] })
    expect(manifest.settings.socket_mode_enabled).toBe(true)
    expect(manifest.settings.event_subscriptions.bot_events).toEqual(['message.im'])
    expect(manifest.features.app_home.messages_tab_read_only_enabled).toBe(false)
    expect(document.querySelector('input[name="appToken"]')).not.toBeNull()
  })

  test('says what Telegram needs when the Pi host here cannot take it', async () => {
    const { client } = fakeClient({ bindings: [], unsupported: [], telegramAvailable: false })
    const root = mount(client)
    await until(() => root.textContent?.includes('Needs Octy’s Pi host') ?? false)
    expect(button(root, 'Connect')?.disabled).toBe(true)
  })

  test('says when this computer cannot run any chat app, not that the Pi host is missing', async () => {
    const { client } = fakeClient({
      bindings: [],
      unsupported: ['telegram', 'slack', 'discord'],
      telegramAvailable: false,
      available: { telegram: false, slack: false, discord: false },
    })
    const root = mount(client)
    await until(() => root.textContent?.includes('Not supported on this computer yet') ?? false)
    expect(root.textContent?.match(/Not supported on this computer yet/gu)?.length).toBe(3)
    expect(root.textContent).not.toContain('Needs Octy’s Pi host')
  })

  test('a browser without Adea Desktop shows the rows but nothing to connect', async () => {
    const { client } = fakeClient(undefined)
    const root = mount(client)
    await until(() => root.textContent?.includes('Needs ADEA Desktop') ?? false)
    expect(button(root, 'Connect')?.disabled).toBe(true)
  })

  test('a bot waiting for its code can get a new one without its token', async () => {
    const { client } = fakeClient({
      bindings: [
        {
          id: 'binding-1',
          provider: 'discord',
          username: 'octy',
          paired: false,
          read: true,
          post: true,
          provedAt: null,
          activity: 'expired',
        },
      ],
      unsupported: [],
      telegramAvailable: true,
      available: { telegram: true, slack: true, discord: true },
    })
    const service = client.messagingConnections('workspace-1')!
    const renewed: string[] = []
    const renewing = {
      ...client,
      messagingConnections: () => ({
        ...service,
        renew: async (agentId: string, id: string) => {
          renewed.push(`${agentId}/${id}`)
          return { id, link: null, code: 'fresh-code', invite: null }
        },
      }),
    } as unknown as AgentHqApiClient
    const root = mount(renewing)
    await until(() => button(root, 'Manage') !== undefined)
    button(root, 'Manage')!.click()
    await until(() => button(document, 'New code') !== undefined)
    button(document, 'New code')!.click()
    await until(() => document.querySelector('[data-pairing-code]') !== null)
    expect(document.querySelector('[data-pairing-code]')!.textContent).toContain('fresh-code')
    expect(renewed).toEqual(['agent-octy/binding-1'])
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
    expect(button(root, 'Manage')?.getAttribute('aria-label')).toMatch(
      /^Manage (Telegram|Slack|Discord)$/
    )
  })

  test('a status check neither clears the token being typed nor replaces the status line', async () => {
    const ticks: (() => void)[] = []
    const real = globalThis.setInterval
    globalThis.setInterval = ((run: () => void) => ticks.push(run)) as unknown as typeof setInterval
    try {
      const row = {
        id: 'binding-1',
        provider: 'telegram' as const,
        username: 'octy_home_bot',
        paired: true,
        read: true,
        post: true,
        provedAt: 1,
        activity: 'ready' as const,
      }
      let state: MessagingConnections = { bindings: [], unsupported: [], telegramAvailable: true }
      const client = {
        listAgents: async () => [octy],
        messagingConnections: () => ({
          list: async () => state,
          connect: notUsed,
          configure: notUsed,
          revoke: async () => {
            state = { ...state, bindings: [] }
          },
        }),
      } as unknown as AgentHqApiClient
      const root = mount(client)
      const check = () => {
        for (const run of ticks) run()
      }
      await until(() => button(root, 'Connect')?.disabled === false)
      button(root, 'Connect')!.click()
      await until(() => token() !== null)
      const typed = token()!
      typed.value = '123:abc'
      state = { ...state, available: { telegram: true, slack: true, discord: true } }
      check()
      await until(() => button(root, 'Connect') !== undefined)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(token()).toBe(typed)
      expect(typed.value).toBe('123:abc')

      state = { ...state, bindings: [row] }
      check()
      await until(() => status() !== null)
      const line = status()!
      const before = line.textContent
      state = { ...state, bindings: [{ ...row, activity: 'expired' }] }
      check()
      await until(() => status()?.textContent !== before)
      // The same live region changed its words, so a screen reader says them.
      expect(status()).toBe(line)

      const disconnect = button(document, 'Disconnect Telegram')!
      disconnect.focus()
      disconnect.click()
      await until(() => token() !== null && document.activeElement === token())
    } finally {
      globalThis.setInterval = real
    }
  })

  test('a bot that is linked but not paired does not read as talking to its Agent', async () => {
    const waiting = {
      id: 'binding-1',
      provider: 'telegram',
      username: 'octy_home_bot',
      paired: false,
      read: true,
      post: true,
      provedAt: null,
      activity: 'waiting_for_pairing',
    } as const
    const { client } = fakeClient({
      bindings: [waiting],
      unsupported: [],
      telegramAvailable: true,
    })
    const root = mount(client)
    await until(() => button(root, 'Manage') !== undefined)
    expect(root.textContent).toContain('@octy_home_bot is not paired with Octy yet.')
    expect(root.textContent).not.toContain('talks to')
  })

  test('a read that fails keeps the bots already shown, and says so when none were read', async () => {
    let failing = false
    const { client } = fakeClient({ bindings: [], unsupported: [], telegramAvailable: true })
    const service = {
      ...client.messagingConnections('workspace-1')!,
      list: async (): Promise<MessagingConnections> => {
        if (failing) throw new Error('unavailable')
        return {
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
        }
      },
    }
    const failingClient = {
      ...client,
      messagingConnections: () => service,
    } as unknown as AgentHqApiClient
    const root = mount(failingClient)
    await until(() => button(root, 'Manage') !== undefined)
    failing = true
    button(root, 'Manage')!.click()
    await until(() => document.querySelector('[role="dialog"]') !== null)
    document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label^="Close"]')!.click()
    await until(() => document.querySelector('[role="dialog"]') === null)
    await promisesSettled()
    expect(root.textContent).toContain('@octy_home_bot talks to Octy.')
    const cold = mount(failingClient)
    await until(() => !cold.textContent?.includes('Checking'))
    expect(cold.textContent).toContain('Couldn’t load.')
    expect(cold.textContent).not.toContain('Needs Octy’s Pi host')
  })

  test('Manage opens on the Agent whose bot the row names', async () => {
    const scout: AgentSummary = {
      ...octy,
      id: 'agent-scout',
      name: 'Scout',
      isWorkspaceLead: false,
    }
    const { client } = fakeClient({ bindings: [], unsupported: [], telegramAvailable: true })
    const service = {
      ...client.messagingConnections('workspace-1')!,
      list: async (agentId: string): Promise<MessagingConnections> => ({
        bindings:
          agentId === scout.id
            ? [
                {
                  id: 'binding-1',
                  provider: 'telegram',
                  username: 'scout_bot',
                  paired: true,
                  read: true,
                  post: true,
                  provedAt: 1,
                  activity: 'ready',
                },
              ]
            : [],
        unsupported: [],
        telegramAvailable: true,
      }),
    }
    const root = mount({
      ...client,
      listAgents: async () => [octy, scout],
      messagingConnections: () => service,
    } as unknown as AgentHqApiClient)
    await until(() => root.textContent?.includes('@scout_bot talks to Scout.') ?? false)
    button(root, 'Manage')!.click()
    await until(() => button(document, 'Disconnect Telegram') !== undefined).catch(() => undefined)
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('@scout_bot')
    expect(document.querySelector('[data-telegram-steps]')).toBeNull()
  })

  test('a pairing that lands after its dialog closed shows on the row', async () => {
    let state: MessagingConnections = { bindings: [], unsupported: [], telegramAvailable: true }
    const landing = Promise.withResolvers<{ id: string; link: string }>()
    const { client } = fakeClient(state)
    const service = {
      ...client.messagingConnections('workspace-1')!,
      list: async () => state,
      connect: () => landing.promise,
    }
    const root = mount({ ...client, messagingConnections: () => service } as AgentHqApiClient)
    await until(() => button(root, 'Connect')?.disabled === false)
    button(root, 'Connect')!.click()
    await until(() => document.querySelector('input[name="token"]') !== null)
    document.querySelector<HTMLInputElement>('input[name="token"]')!.value = 'typed'
    document
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    document.querySelector<HTMLButtonElement>('[role="dialog"] [aria-label^="Close"]')!.click()
    await until(() => document.querySelector('[role="dialog"]') === null)
    state = {
      ...state,
      bindings: [
        {
          id: 'binding-1',
          provider: 'telegram',
          username: 'octy_home_bot',
          paired: false,
          read: true,
          post: true,
          provedAt: null,
        },
      ],
    }
    landing.resolve({ id: 'binding-1', link: 'https://t.me/octy_home_bot?start=code' })
    await until(() => button(root, 'Manage') !== undefined)
  })
})
