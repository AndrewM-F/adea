import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RoamSession } from '../shell/src/local-agent/roam-routes'
import { createRoamChats } from '../shell/src/pi-device/roam-chats'

const HOME = 'workspace-1'
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const row = (id: string, name: string) => ({ id, name, madeAt: 1_000, touchedAt: 2_000 })
const chat = (id: string, title: string) => ({
  id,
  title,
  createdAt: '1970-01-01T00:00:01.000Z',
  updatedAt: '1970-01-01T00:00:02.000Z',
})

/** A Roam that answers like the bridge and writes down what reached it, in order. */
function setup(attachWaitMs = 1_000) {
  const root = mkdtempSync(join(tmpdir(), 'roam-chats-'))
  roots.push(root)
  const file = join(root, 'roam-chats.json')
  const state = {
    on: true,
    ready: true,
    mcp: 'works' as 'works' | 'refuses' | 'hangs',
    live: [row('chat-1', 'Tea'), row('chat-2', 'Coffee')],
    archived: [] as { id: string; name: string; archivedAt: number }[],
    machines: false,
  }
  const seen: string[] = []
  const forgotten: string[] = []
  const codes: string[] = []
  const given: unknown[] = []
  const roam: RoamSession = {
    async call(op, input) {
      seen.push(op)
      if (op === 'mcp.add') given.push(input)
      if (op === 'turns.create') return { ok: { session: 'chat-9', conversation: 'main' } }
      if (!state.ready) return { error: { code: 'unavailable' } }
      if (op === 'sessions.archived') return { ok: { sessions: state.archived } }
      if (op === 'context.transcript') return { ok: { excerpts: [], next: 0, more: false } }
      return { ok: {} }
    },
    watch(op, _input, { event, end }) {
      seen.push(op)
      queueMicrotask(() => {
        if (!state.ready || (op === 'mcp.watch' && state.mcp === 'refuses'))
          end({ code: 'unavailable' })
        else if (op === 'sessions.list') event({ sessions: state.live })
        else if (op === 'mcp.watch' && state.mcp === 'works') event({ servers: [] })
      })
      return () => {}
    },
  }
  const make = () =>
    createRoamChats({
      file,
      session: (workspaceId) => (state.on && workspaceId === HOME ? roam : undefined),
      current: () => HOME,
      memory: {
        address: (_workspaceId, chatId) => `http://127.0.0.1:1/chat/${chatId}`,
        forget: (chatId) => forgotten.push(chatId),
      },
      machines: {
        offered: () => state.machines,
        address: (_workspaceId, chatId) => `http://127.0.0.1:2/chat/${chatId}`,
        forget: (chatId) => forgotten.push(chatId),
      },
      attachWaitMs,
      log: (code) => codes.push(code),
    })
  return { state, seen, given, forgotten, codes, file, make, chats: make() }
}
const signal = () => AbortSignal.timeout(5_000)
const send = (session: string) => ({ session, conversation: 'main', text: 'hello' })

test('a chat has its memory before its agent starts, once in each run of the app', async () => {
  const { chats, seen, make } = setup()
  await chats.session(HOME)!.call('conversation.send', send('chat-1'), signal())
  await chats.session(HOME)!.call('conversation.send', send('chat-1'), signal())
  expect(seen).toEqual(['mcp.watch', 'mcp.add', 'conversation.send', 'conversation.send'])
  seen.length = 0
  await make().session(HOME)!.call('canvas.send', { workspace: 'chat-1' }, signal())
  expect(seen).toEqual(['mcp.watch', 'mcp.add', 'canvas.send'])
})

test('two messages at once wait for the same memory', async () => {
  const { chats, seen } = setup()
  const roam = chats.session(HOME)!
  await Promise.all([1, 2].map(() => roam.call('conversation.send', send('chat-1'), signal())))
  expect(seen.filter((op) => op === 'mcp.add')).toHaveLength(1)
  expect(seen.slice(0, 2)).toEqual(['mcp.watch', 'mcp.add'])
})

test('a session that people outside write to gets no memory', async () => {
  const { chats, seen } = setup()
  const ask = { session: { id: 'chat-1' }, text: 'hello', requestId: 'one' }
  await chats.session(HOME, { memory: false })!.call('sessions.ask', ask, signal())
  expect(seen).toEqual(['sessions.ask'])
  await chats.session(HOME)!.call('sessions.ask', ask, signal())
  expect(seen).toEqual(['sessions.ask', 'mcp.watch', 'mcp.add', 'sessions.ask'])
})

test('reading a chat starts no server and attaches nothing', async () => {
  const { chats, seen } = setup()
  await chats.session(HOME)!.call('conversation.entries', send('chat-1'), signal())
  await chats.history.transcript('chat-1', 0)
  expect(seen).toEqual(['conversation.entries', 'context.transcript'])
})

test('a chat goes on without memory when it cannot be set, and the next message tries again', async () => {
  const { chats, seen, state, codes } = setup()
  state.mcp = 'refuses'
  const roam = chats.session(HOME)!
  expect(await roam.call('conversation.send', send('chat-1'), signal())).toEqual({ ok: {} })
  expect(codes).toEqual(['ROAM_TOOLS_NOT_ATTACHED'])
  state.mcp = 'works'
  await roam.call('conversation.send', send('chat-1'), signal())
  expect(seen.slice(-2)).toEqual(['mcp.add', 'conversation.send'])
})

test('a message does not wait for ever, and one that was cancelled meanwhile is not sent', async () => {
  const { chats, seen, state } = setup(20)
  state.mcp = 'hangs'
  const roam = chats.session(HOME)!
  await roam.call('conversation.send', send('chat-1'), signal())
  expect(seen).toEqual(['mcp.watch', 'conversation.send'])
  const cancelled = await roam.call('conversation.send', send('chat-2'), AbortSignal.abort())
  expect(cancelled).toEqual({ error: { code: 'cancelled' } })
  expect(seen.filter((op) => op === 'conversation.send')).toHaveLength(1)
})

test('a question that was stopped while its memory was being set is never asked', async () => {
  const { chats, seen } = setup()
  const stop = chats.session(HOME)!.watch('sessions.ask', send('chat-1'), {
    event: () => {},
    end: () => {},
  })
  stop()
  await Bun.sleep(20)
  expect(seen).not.toContain('sessions.ask')
})

test('the list holds archived chats too and stays while Roam is off', async () => {
  const { chats, state, make } = setup()
  state.archived = [{ id: 'chat-3', name: 'Old', archivedAt: 1_000 }]
  const all = await chats.history.chats(HOME)
  expect(all.map(({ id }) => id).toSorted()).toEqual(['chat-1', 'chat-2', 'chat-3'])
  expect(all).toContainEqual(chat('chat-1', 'Tea'))
  state.ready = false
  expect(await chats.history.chats(HOME)).toEqual(all)
  state.on = false
  expect(await make().history.chats(HOME)).toEqual(all)
  expect(chats.history.transcript('chat-1', 0)).rejects.toThrow('ROAM_OFF')
  expect(await chats.history.chats('workspace-2')).toEqual([])
})

test('chats the window shows are known without a backup, and a deleted one is forgotten', async () => {
  const { chats, state, forgotten } = setup()
  const roam = chats.session(HOME)!
  const shown = Promise.withResolvers<unknown>()
  roam.watch('sessions.list', {}, { event: shown.resolve, end: () => {} })
  expect(await shown.promise).toEqual({ sessions: state.live })
  await roam.call('sessions.remove', { session: 'chat-2' }, signal())
  // Its memory's address and its computers'.
  expect(forgotten).toEqual(['chat-2', 'chat-2'])
  state.on = false
  expect(await chats.history.chats(HOME)).toEqual([chat('chat-1', 'Tea')])
})

test('a damaged list is an error while Roam is off, and Roam writes it anew', async () => {
  const { chats, state, file } = setup()
  writeFileSync(file, '{')
  state.on = false
  expect(chats.history.chats(HOME)).rejects.toThrow('ROAM_CHATS_UNREADABLE')
  state.on = true
  expect(await chats.history.chats(HOME)).toHaveLength(2)
  expect(JSON.parse(readFileSync(file, 'utf8'))[HOME]).toHaveLength(2)
})

test('nothing is kept for a workspace that never used Roam', async () => {
  const { chats, state, file } = setup()
  state.on = false
  expect(await chats.history.chats(HOME)).toEqual([])
  expect(existsSync(file)).toBe(false)
})

for (const [name, text] of [
  ['of another shape', '[]'],
  ['with another shape for the workspace', JSON.stringify({ [HOME]: { lost: true } })],
  ['with a chat that has no id', JSON.stringify({ [HOME]: [chat('chat-1', 'Tea'), null] })],
] as const)
  test(`a list ${name} is damaged too, not empty`, async () => {
    const { chats, state, file } = setup()
    writeFileSync(file, text)
    state.on = false
    await expect(chats.history.chats(HOME)).rejects.toThrow('ROAM_CHATS_UNREADABLE')
    state.on = true
    expect(await chats.history.chats(HOME)).toHaveLength(2)
    state.on = false
    expect(await chats.history.chats(HOME)).toHaveLength(2)
  })

test("replacing a damaged list does not pass another workspace's chats for none", async () => {
  const { chats, state, file, make } = setup()
  writeFileSync(file, `{"${HOME}":[],"workspace-2":[{"id":"chat-9"`)
  await chats.history.chats(HOME)
  state.on = false
  expect(await make().history.chats(HOME)).toHaveLength(2)
  await expect(make().history.chats('workspace-2')).rejects.toThrow('ROAM_CHATS_UNREADABLE')
})

test('a disk that takes no write does not keep the chats out of a copy', async () => {
  const { chats, codes, file } = setup()
  // A folder where the file goes: it cannot be read, and nothing can be written over it.
  mkdirSync(file)
  expect(await chats.history.chats(HOME)).toHaveLength(2)
  expect(codes).toEqual(['ROAM_CHATS_NOT_KEPT'])
})

test("the sessions behind ADEA's own conversations are not among the chats", async () => {
  const { chats, state } = setup()
  const name = `ADEA conversation conv_${'a'.repeat(64)}`
  state.live.push(row('turns-1', name))
  const read = (roam: RoamSession) =>
    new Promise<string[]>((resolve) => {
      roam.watch(
        'sessions.list',
        {},
        {
          event: (value) =>
            resolve((value as { sessions: { id: string }[] }).sessions.map(({ id }) => id)),
          end: () => resolve([]),
        }
      )
    })
  expect(await read(chats.session(HOME)!)).toEqual(['chat-1', 'chat-2'])
})

test('a message that names its chat by id has its memory too', async () => {
  const { chats, seen } = setup()
  chats
    .session(HOME)!
    .watch('sessions.ask', { session: { id: 'chat-1' }, text: 'hi' }, { event() {}, end() {} })
  while (!seen.includes('sessions.ask')) await Bun.sleep(1)
  expect(seen).toEqual(['mcp.watch', 'mcp.add', 'sessions.ask'])
})

test("only ADEA's own conversations get the workspace's computers, and never one people outside write to", async () => {
  const { chats, given, state } = setup()
  const name = `ADEA conversation conv_${'a'.repeat(64)}`
  const run = { session: 'chat-9', text: 'hello', requestId: 'one' }
  const names = () => given.splice(0).map((input) => (input as { name: string }).name)
  const roam = chats.session(HOME)!
  state.machines = true
  await roam.call('conversation.send', send('chat-1'), signal())
  expect(names()).toEqual(['Adea memory'])
  const outside = chats.session(HOME, { memory: false })!
  await outside.call('turns.create', { requestId: 'one', name }, signal())
  await outside.call('turns.run', run, signal())
  expect(names()).toEqual([])
  // A workspace this computer is not paired with yet offers none, and the next message sees it.
  state.machines = false
  await roam.call('turns.create', { requestId: 'one', name }, signal())
  await roam.call('turns.run', run, signal())
  expect(names()).toEqual(['Adea memory'])
  state.machines = true
  await roam.call('turns.run', run, signal())
  expect(names()).toContain('Adea computers')
  await roam.call('turns.run', run, signal())
  expect(names()).toEqual([])
})
