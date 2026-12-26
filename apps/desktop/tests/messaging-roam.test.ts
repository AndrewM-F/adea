// Telegram, Slack and Discord answered by this computer's Pi Roam. The local agent, its store, the
// gateway and its connections are the real ones; the three services and Roam are stand-ins. This
// Roam knows what a session takes from its workspace, as the real one does.
import { afterEach, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RoamTurnState } from '../../../packages/types/src/roam/turns'
import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamTurns } from '../shell/src/local-agent/roam-turns'
import { createLocalAgent } from '../shell/src/local-agent/service'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import { derivePiDeviceIdentity } from '../shell/src/pi-device/identity'
import { deriveLocalPiDevicePairing } from '../shell/src/pi-device/local-pairing'
import { type ChatProvider, startChatProviders } from './support/chat-provider-servers'

const PROVIDERS = ['telegram', 'slack', 'discord'] as const
const until = async (what: string, check: () => unknown) => {
  for (const end = Date.now() + 15_000; !(await check()); await Bun.sleep(10))
    if (Date.now() > end) throw new Error(`not reached: ${what}`)
}

type Chat = {
  id: string
  requestId: string
  inherits: boolean
  private: boolean
  /** What was turned on for this session alone. */
  shown: Set<string>
  model: { provider: string; model: string; thinking: string }
}
type Message = {
  session: string
  text: string
  applying: string[]
  private: boolean
  provider: string
  state: RoamTurnState
  watchers: Set<() => void>
}

function fakeRoam() {
  const roam = {
    /** The workspace's own settings, by name: agent tools, MCP servers and providers. */
    above: new Map([
      ['tools', 'pi.tools.coding'],
      ['code', 'pi.harness.codemode'],
      ['files', 'pi.mcp.server'],
      ['key-1', 'pi.providers.compatible'],
      ['key-2', 'pi.providers.compatible'],
      ['network', 'pi.agent-to-agent.messages'],
    ]),
    /** A device rule that no session can turn off. */
    forced: new Set(['network']),
    model: { provider: 'key-1', model: 'm', thinking: 'off' },
    answers: true,
    chats: [] as Chat[],
    messages: new Map<string, Message>(),
    withMemory: 0,
    tell(message: Message, state: RoamTurnState) {
      message.state = state
      for (const watcher of message.watchers) watcher()
    },
  }
  const applying = (chat: Chat) =>
    [...roam.above.keys()].filter(
      (thing) => roam.forced.has(thing) || (chat.inherits ? true : chat.shown.has(thing))
    )
  const chatOf = (id: unknown) => roam.chats.find((chat) => chat.id === id)!
  const session: RoamSession = {
    async call(op, input: any) {
      if (op === 'turns.create') {
        const { requestId } = input
        let chat = roam.chats.find((each) => each.requestId === requestId)
        if (!chat) {
          const id = `chat-${roam.chats.length + 1}`
          chat = {
            id,
            requestId,
            model: roam.model,
            inherits: true,
            private: false,
            shown: new Set(),
          }
          roam.chats.push(chat)
        }
        return { ok: { session: chat.id, conversation: 'main' } }
      }
      const chat = chatOf(input.place ?? input.session)
      if (op === 'places.setInherits') chat.inherits = input.inherits
      else if (op === 'people.limitAccess') chat.private = true
      else if (op === 'places.switchSetting')
        chat.shown[input.on ? 'add' : 'delete'](input.thing as string)
      else if (op === 'sessions.setModel') chat.model = input.model
      else return { error: { code: 'unknown_op' } }
      return { ok: null }
    },
    watch(op, input: any, { event }) {
      const say = (value: unknown) => {
        queueMicrotask(() => event(value))
        return () => {}
      }
      if (op === 'setup.status')
        return say({ ready: true, model: { ...roam.model, offered: true } })
      if (op === 'places.settings') {
        const chat = chatOf(input.place)
        const on = applying(chat)
        return say({
          kind: 'settings',
          place: { inherits: chat.inherits, private: chat.private },
          settings: [
            { thing: 'agent', kind: 'pi.sessions.agent', source: 'here', state: 'applies' },
            ...[...roam.above].map(([thing, kind]) => {
              return { thing, kind, source: 'above', state: on.includes(thing) ? 'applies' : 'off' }
            }),
          ],
        })
      }
      if (op !== 'turns.run') throw new Error(`unknown watch ${op}`)
      const chat = chatOf(input.session)
      const message: Message = roam.messages.get(input.requestId) ?? {
        session: chat.id,
        text: input.text,
        applying: applying(chat),
        private: chat.private,
        provider: chat.model.provider,
        state: { state: 'working', entry: 1 },
        watchers: new Set(),
      }
      expect(message.text).toBe(input.text)
      roam.messages.set(input.requestId, message)
      const tell = () => event({ type: 'state', ...message.state })
      message.watchers.add(tell)
      if (roam.answers && message.state.state === 'working')
        message.state = { state: 'answered', text: `Roam: ${chat.id}`, entry: 1 }
      queueMicrotask(tell)
      return () => void message.watchers.delete(tell)
    },
  }
  return { roam, session }
}

const ends: (() => void)[] = []
afterEach(() => {
  for (const end of ends.splice(0).toReversed()) end()
})

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'messaging-roam-'))
  ends.push(() => rmSync(dir, { recursive: true, force: true }))
  const chat = startChatProviders()
  ends.push(() => chat.stop())
  const RealWebSocket = globalThis.WebSocket
  globalThis.WebSocket = class extends RealWebSocket {
    constructor(url: string | URL) {
      super(chat.socketAddress(String(url)))
    }
  } as typeof WebSocket
  ends.push(() => void (globalThis.WebSocket = RealWebSocket))
  const seed = Buffer.alloc(32, 9)
  const identity = derivePiDeviceIdentity(seed)
  const pairing = deriveLocalPiDevicePairing(seed, identity)
  const store = openLocalAgentStore(join(dir, 'store.sqlite'))
  const vault = new Map<string, string>()
  const { roam, session } = fakeRoam()
  const state = { on: true, paid: false }
  const start = () => {
    const agent = createLocalAgent({
      store,
      scope: () => ({ identity, pairing }),
      // The Pi host is not there at all: nothing here may need it.
      host: () => undefined,
      roamTurns: {
        ...createRoamTurns({
          dir: join(dir, 'roam-turns'),
          session: (_workspace, given) => {
            if (given?.memory) roam.withMemory += 1
            return state.paid ? { ...session, paid: true } : session
          },
          current: () => 'home',
          retryMs: 5,
        }),
        on: () => state.on,
      },
      messagingSecrets: {
        get: (id) => vault.get(id),
        set: (id, value) => void vault.set(id, value),
        delete: (id) => void vault.delete(id),
      },
      authorizeMessaging: () => true,
      fetchImpl: chat.fetchImpl,
    })
    agent.messaging!.start()
    ends.push(() => agent.messaging!.close())
    return agent
  }
  let agent = start()
  const request = async (method: string, path: string, body?: unknown) =>
    (await agent.request({
      method,
      path: `/v1/workspaces/${pairing.controlPlaneWorkspaceId}${path}`,
      ...(body === undefined ? {} : { body }),
    })) as { status: number; body: any }
  const connections = async (path = '') =>
    `/messaging-connections/${(await request('GET', '/agents/lead')).body.lead.id}${path}`
  const bindingOf = async (provider: ChatProvider) =>
    (await request('GET', await connections())).body.bindings.find(
      (row: any) => row.provider === provider
    )
  async function connect(provider: ChatProvider): Promise<string> {
    const { status, body } = await request('POST', await connections(), {
      provider,
      ...chat.credentials[provider],
    })
    expect(status).toBe(201)
    await until(`${provider} is connected`, () => chat.connections[provider] > 0)
    const code =
      provider === 'telegram' ? `/start ${new URL(body.link).searchParams.get('start')}` : body.code
    chat.send(provider, code)
    await until(`${provider} is paired`, async () => (await bindingOf(provider)).paired)
    return body.id
  }
  const restart = () => {
    agent.messaging!.close()
    for (const message of roam.messages.values()) message.watchers.clear()
    agent = start()
  }
  return { dir, chat, roam, store, state, request, connections, connect, restart }
}

test('each chat app gets one answer to each message, from a session of its own without tools', async () => {
  const { chat, roam, connect } = setup()
  for (const provider of PROVIDERS) await connect(provider)
  for (const words of ['First', 'Second'])
    for (const provider of PROVIDERS) {
      const count = chat.replies[provider].length
      chat.send(provider, `${words} on ${provider}`)
      await until(`${provider} answers`, () => chat.replies[provider].length > count)
    }
  // Every message was delivered twice, so a second answer would come now.
  await Bun.sleep(300)
  for (const provider of PROVIDERS) expect(chat.replies[provider]).toHaveLength(2)
  expect(roam.chats).toHaveLength(3)
  expect(roam.messages.size).toBe(6)
  for (const message of roam.messages.values()) {
    expect(message.applying).toEqual(['key-1', 'network'])
    expect(message.private).toBe(true)
  }
  expect(roam.withMemory).toBe(0)
  expect([...roam.messages.values()][0]!.text).toContain('private external messaging conversation')
  expect(chat.problems).toEqual([])
}, 60_000)

test('a message is answered once when ADEA restarts in the middle of it', async () => {
  const { chat, roam, connect, restart } = setup()
  await connect('telegram')
  roam.answers = false
  chat.send('telegram', 'Think about it')
  await until('Roam has it', () => roam.messages.size === 1)
  restart()
  await until('it is followed again', () => [...roam.messages.values()][0]!.watchers.size > 0)
  roam.tell([...roam.messages.values()][0]!, { state: 'answered', text: 'Done.', entry: 1 })
  await until('the answer is there', () => chat.replies.telegram.length > 0)
  await Bun.sleep(300)
  expect(chat.replies.telegram.map(({ text }) => text)).toEqual(['Done.'])
  expect(roam.messages.size).toBe(1)
}, 60_000)

test('a connection that was removed gets no answer', async () => {
  const { chat, roam, connect, connections, request } = setup()
  const id = await connect('telegram')
  roam.answers = false
  chat.send('telegram', 'Are you there?')
  await until('Roam has it', () => roam.messages.size === 1)
  expect((await request('DELETE', await connections(`/${id}`))).status).toBe(204)
  roam.tell([...roam.messages.values()][0]!, { state: 'answered', text: 'Yes.', entry: 1 })
  await Bun.sleep(500)
  expect(chat.replies.telegram).toEqual([])
}, 60_000)

test('a session follows the model of the workspace, and drops the key of the one before', async () => {
  const { chat, roam, connect } = setup()
  await connect('telegram')
  chat.send('telegram', 'One')
  await until('the first answer', () => chat.replies.telegram.length === 1)
  roam.model = { provider: 'key-2', model: 'other', thinking: 'low' }
  // Added to the workspace later: it must not reach the session either.
  roam.above.set('new', 'pi.mcp.server')
  chat.send('telegram', 'Two')
  await until('the second answer', () => chat.replies.telegram.length === 2)
  const [, second] = [...roam.messages.values()]
  expect(second!.applying).toEqual(['key-2', 'network'])
  expect(second!.provider).toBe('key-2')
}, 60_000)

test('nothing is sent while a tool cannot be turned off', async () => {
  const { chat, roam, connect, store } = setup()
  await connect('telegram')
  roam.forced.add('tools')
  chat.send('telegram', 'Hello')
  await until('the turn has ended', () => {
    const channel = store
      .listChannels()
      .find(({ idempotencyKey }) => idempotencyKey?.startsWith('messaging:'))
    return channel && (store.latestLeadTurn(channel.id)?.status as any)?.state === 'failed'
  })
  expect(roam.messages.size).toBe(0)
  expect(roam.chats).toHaveLength(1)
}, 60_000)

test('without the setting a new conversation needs the Pi host, and one on Roam stays there', async () => {
  const { chat, connect, connections, request, state } = setup()
  await connect('telegram')
  chat.send('telegram', 'One')
  await until('the first answer', () => chat.replies.telegram.length === 1)
  state.on = false
  const { body } = await request('GET', await connections())
  expect(body.available).toEqual({ telegram: false, slack: false, discord: false })
  chat.send('telegram', 'Two')
  await until('the second answer', () => chat.replies.telegram.length === 2)
}, 60_000)

test('a chat app never spends the money of a workspace that pays for its chats', async () => {
  const { chat, roam, connect, connections, request, state } = setup()
  await connect('telegram')
  chat.send('telegram', 'One')
  await until('the first answer', () => chat.replies.telegram.length === 1)
  state.paid = true
  const { body } = await request('GET', await connections())
  expect(body.available.telegram).toBe(false)
  chat.send('telegram', 'Two')
  await Bun.sleep(500)
  expect(roam.messages.size).toBe(1)
}, 60_000)

test('a chat that began on the Pi host goes on in Roam, and its new session is told what was said', async () => {
  const { chat, connect, dir, roam } = setup()
  await connect('telegram')
  chat.send('telegram', 'My cat is called Miso')
  await until('the first answer', () => chat.replies.telegram.length === 1)
  // As if the Pi host had answered it.
  const kept = new Database(join(dir, 'store.sqlite'))
  kept.run('UPDATE lead_turns SET host = NULL')
  kept.close()
  const texts = () => [...roam.messages.values()].map(({ text }) => text)
  chat.send('telegram', 'What is my cat called?')
  await until('the second answer', () => chat.replies.telegram.length === 2)
  expect(texts()[1]).toContain('My cat is called Miso')
  expect(texts()[1]).toEndWith('What is my cat called?')
  chat.send('telegram', 'Thanks')
  await until('the third answer', () => chat.replies.telegram.length === 3)
  expect(texts()[2]).not.toContain('Miso')
}, 60_000)
