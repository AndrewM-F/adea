// On Linux the keyring answers after the write was sent. Linking a bot waits for it: a refusal is
// told at once and leaves no link, instead of a bot that works until the next start and then has
// no token.
import { afterEach, expect, test } from 'bun:test'

import { createSecretsKeychainPort } from '../shell/src/desktop-auth-store'
import { createMessagingConnector } from '../shell/src/local-agent/messaging/connector'
import {
  createMessagingTokenStore,
  MESSAGING_TOKENS_ACCOUNT,
} from '../shell/src/local-agent/messaging/token-store'
import { openLocalAgentStore } from '../shell/src/local-agent/store'

const TOKEN = ['123456789', 'A'.repeat(35)].join(':')

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

async function connector(write: () => Promise<void>) {
  const items = new Map<string, string>()
  const port = await createSecretsKeychainPort({
    secrets: {
      get: async ({ name }) => items.get(name) ?? null,
      set: async ({ name, value }) => {
        await write()
        items.set(name, value)
      },
      delete: async ({ name }) => items.delete(name),
    },
    accounts: [MESSAGING_TOKENS_ACCOUNT],
  })
  const calls: string[] = []
  const store = openLocalAgentStore(':memory:')
  const messaging = createMessagingConnector({
    store,
    workspaceId: () => 'workspace-1',
    eligible: () => true,
    run: async () => ({ state: 'answer', text: 'hi' }),
    secrets: createMessagingTokenStore(port),
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split('/').at(-1)!
      calls.push(method)
      if (method === 'getUpdates')
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      const result =
        method === 'getMe'
          ? {
              is_bot: true,
              id: Number(/bot(\d+):/.exec(String(input))![1]),
              username: 'octy_bot',
              can_join_groups: false,
            }
          : { url: '' }
      return Response.json({ ok: true, result })
    }) as typeof fetch,
  })
  stops.push(() => {
    messaging.close()
    store.close()
  })
  return { messaging, store, calls, items }
}

test('a keyring that refuses the token is told when linking, and leaves no link', async () => {
  const { messaging, store, calls } = await connector(async () => {
    throw new Error('Cannot create an item in a locked collection')
  })
  await expect(messaging.connect('agent-octy', TOKEN, () => true)).rejects.toMatchObject({
    code: 'credential_store_unavailable',
  })
  expect(store.messagingBindings()).toEqual([])
  expect(messaging.list('agent-octy')).toEqual([])
  expect(calls).not.toContain('getUpdates')
})

test('the same bot cannot be linked twice while the keyring is still answering', async () => {
  const answered = Promise.withResolvers<void>()
  const { messaging, store, items } = await connector(() => answered.promise)
  const first = messaging.connect('agent-octy', TOKEN, () => true)
  while (store.messagingBindings().length === 0) await Bun.sleep(0)
  await expect(messaging.connect('agent-other', TOKEN, () => true)).rejects.toMatchObject({
    code: 'binding_conflict',
  })
  answered.resolve()
  const linked = await first
  expect(messaging.list('agent-octy').map((row) => row.id)).toEqual([linked.id])
  expect(items.get(MESSAGING_TOKENS_ACCOUNT)).toContain(linked.id)
})

test('removing an agent stops every bot it has, also when the keyring refuses to drop a token', async () => {
  let refuse = false
  const { messaging, store } = await connector(async () => {
    if (refuse) throw new Error('Cannot create an item in a locked collection')
  })
  await messaging.connect('agent-octy', TOKEN, () => true)
  store.insertMessagingChannelBinding({
    id: 'binding-slack',
    provider: 'slack',
    workspaceId: 'workspace-1',
    agentId: 'agent-octy',
    account: { id: 'U1', name: 'octy' },
    teamId: 'T1',
    teamName: 'Team',
    conversationId: null,
    senderId: null,
    read: true,
    post: true,
    pairingDigest: null,
    createdAt: 1,
    revision: 0,
    cursor: null,
    provedAt: null,
  })
  // One refused write, and the store takes nothing more until the app starts again.
  refuse = true
  await expect(
    messaging.connect('agent-other', TOKEN.replace('123456789', '987654321'), () => true)
  ).rejects.toMatchObject({ code: 'credential_store_unavailable' })
  expect(messaging.list('agent-octy')).toHaveLength(2)

  expect(() => messaging.revokeAgent('agent-octy')).toThrow()
  expect(messaging.list('agent-octy')).toEqual([])
})
