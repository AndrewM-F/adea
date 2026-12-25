import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createHomeBackup } from '../shell/src/local-agent/home-backup'
import type { ProjectConversationAuthorization } from '../shell/src/local-agent/project-conversations'
import { openLocalAgentStore } from '../shell/src/local-agent/store'
import {
  roamHistoryOf,
  type RoamChat,
  type RoamExcerpt,
  type RoamHistoryAccess,
} from '../shell/src/pi-device/roam-history'
import { createPiSyncPublisher } from '../shell/src/pi-device/sync/publish'
import { roamSyncSessions } from '../shell/src/pi-device/sync/roam-sessions'

const WORKSPACE = 'workspace-1'
const PASSPHRASE = 'a long enough passphrase'
const AT = Date.parse('2026-12-24T20:00:00.000Z')
const folders: string[] = []
const stores: ReturnType<typeof openLocalAgentStore>[] = []
afterEach(() => {
  // Windows keeps the files of an open store.
  for (const store of stores.splice(0)) store.close()
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true })
})
const folder = () => {
  const made = mkdtempSync(join(tmpdir(), 'roam-copies-'))
  folders.push(made)
  return made
}

const chat = (id: string, title: string): RoamChat => ({
  id,
  title,
  createdAt: new Date(AT).toISOString(),
  updatedAt: new Date(AT + 60_000).toISOString(),
})

/** Roam as the bridge answers: two entries looked at per page, most of them tool work. */
function roam(said: Record<string, RoamExcerpt[]>, last = 9) {
  const state = { off: false, last }
  const access: RoamHistoryAccess = {
    chats: async (workspaceId) =>
      workspaceId === WORKSPACE ? Object.keys(said).map((id) => chat(id, `Chat ${id}`)) : [],
    transcript: async (id, after) => {
      if (state.off) throw new Error('off')
      const next = Math.min(after + 2, state.last)
      return {
        excerpts: said[id]!.filter(({ entry }) => entry > after && entry <= next),
        next,
        more: next < state.last,
      }
    },
  }
  return { access, state, said }
}

/** A seal of the real shape that only carries its text. */
const seal = (value: string, field = 'body') =>
  ({
    workspaceId: WORKSPACE,
    messageId: 'm',
    field,
    ckv: 1,
    nonce: 'A'.repeat(16),
    ciphertext: Buffer.from(value).toString('base64url'),
  }) as never
const unsealed = (sealed: unknown) =>
  Buffer.from((sealed as { ciphertext: string }).ciphertext, 'base64url').toString()

function home(access?: RoamHistoryAccess) {
  const store = openLocalAgentStore(join(folder(), 'store.sqlite'))
  stores.push(store)
  const authorize = (async () => ({
    scope: { workspaceId: WORKSPACE, accountId: 'account', runtimeNodeId: 'node' },
    assertCurrent() {},
  })) as unknown as ProjectConversationAuthorization
  const backup = createHomeBackup({
    store,
    authorize,
    roamHistory: () => access,
    userId: () => 'person',
    leadAgentId: () => 'octy',
    open: async (sealed) => unsealed(sealed),
    seal: async (_id, _field, value) => seal(value),
    openField: async (_id, _field, sealed) => unsealed(sealed),
    sealField: async (_id, _field, value) => seal(value),
  })
  const run = (operation: string, file?: string) =>
    backup({ operation, workspaceId: WORKSPACE, passphrase: PASSPHRASE, file }) as Promise<
      Record<string, never>
    >
  const send = (part: number, content: string) =>
    backup({ operation: 'send', workspaceId: WORKSPACE, part, content })
  return { store, run, send }
}

const SAID: RoamExcerpt[] = [
  { entry: 1, role: 'user', text: 'plan the walrus trip', at: AT },
  { entry: 7, role: 'assistant', text: 'Booked with sk-live_abcdefgh1234', at: AT + 1000 },
  { entry: 8, role: 'compaction', text: '' },
  { entry: 9, role: 'handoff', text: 'Goal: pack the bags', at: AT + 2000 },
]

describe('Pi Roam chats in the Home backup', () => {
  test('a chat goes through the encrypted file and comes back as a readable conversation', async () => {
    const { file, omittedChats } = await home(roam({ a: SAID, b: SAID }).access).run('export')
    expect(omittedChats).toBeUndefined()
    expect(file as string).not.toContain('walrus')

    const fresh = home()
    expect(await fresh.run('restore', file)).toEqual({ conversations: 2, sessions: 0 } as never)
    const { channels, messages } = fresh.store.homeBackupRows(WORKSPACE, 100)
    expect(channels.map(({ id, kind, title }) => [id, kind, title])).toEqual([
      ['a', 'direct_agent', 'Chat a'],
      ['b', 'direct_agent', 'Chat b'],
    ])
    const restored = messages.filter(({ channelId }) => channelId === 'a')
    expect(restored.map(({ sender }) => sender.kind)).toEqual(['user', 'agent', 'agent'])
    expect(restored.map(({ createdAt }) => Date.parse(createdAt) - AT)).toEqual([0, 1000, 2000])
    expect(restored.map(({ bodySealed }) => unsealed(bodySealed))).toEqual([
      'plan the walrus trip',
      'Booked with [secret redacted]',
      'Goal: pack the bags',
    ])
  })

  test('a conversation of before that the agent answered is copied with its answer', async () => {
    const source = home()
    await source.run('restore', (await home(roam({ old: SAID }).access).run('export')).file)
    const fresh = home()
    const { channels, messages } = source.store.homeBackupRows(WORKSPACE, 100)
    fresh.store.insertChannel(channels[0]!)
    for (const [index, field] of [
      'prompt',
      'answer',
      'conclusion:dlg_00000000000000000000000000',
    ].entries())
      fresh.store.insertRestoredMessage({
        ...messages[index]!,
        bodySealed: seal(`said as ${field}`, field),
      })
    const target = home()
    await target.run('restore', (await fresh.run('export')).file)
    expect(
      target.store
        .homeBackupRows(WORKSPACE, 100)
        .messages.map(({ bodySealed }) => unsealed(bodySealed))
    ).toEqual([
      'said as prompt',
      'said as answer',
      'said as conclusion:dlg_00000000000000000000000000',
    ])
  })

  test('a message longer than most is copied whole', async () => {
    const source = home()
    await source.run('restore', (await home(roam({ old: SAID }).access).run('export')).file)
    const { channels, messages } = source.store.homeBackupRows(WORKSPACE, 100)
    const fresh = home()
    fresh.store.insertChannel(channels[0]!)
    // Short paths grow when they are redacted, so the copy holds more than was written.
    const long = 'see /a '.repeat(20_000)
    fresh.store.insertRestoredMessage({
      ...messages[0]!,
      bodySealed: seal(long),
    })
    const target = home()
    await target.run('restore', (await fresh.run('export')).file)
    const [kept] = target.store.homeBackupRows(WORKSPACE, 100).messages
    expect(unsealed(kept!.bodySealed)).toBe(long.replaceAll('/a', '[private path]'))
  })

  const longChats = (count: number, said = 'hi'): RoamHistoryAccess => ({
    ...roam({ a: [], b: [] }).access,
    transcript: async () => ({
      excerpts: Array.from({ length: count }, (_, at) => ({
        entry: at + 1,
        role: 'user' as const,
        text: said,
      })),
      next: count,
      more: false,
    }),
  })

  test('a file that older apps can read stays one, and a larger Home still comes back whole', async () => {
    const version = (file: unknown) => (JSON.parse(file as string) as { version: number }).version
    expect(version((await home(longChats(5_000)).run('export')).file)).toBe(1)
    const { file } = await home(longChats(6_000)).run('export')
    expect(version(file)).toBe(2)
    const fresh = home()
    await fresh.run('restore', file)
    expect(fresh.store.homeBackupRows(WORKSPACE, 20_000).messages).toHaveLength(12_000)
    // More text than the first version holds, in few messages.
    const wide = await home(longChats(40, 'word '.repeat(13_000))).run('export')
    expect(version(wide.file)).toBe(2)
    await home().run('restore', wide.file)
  })

  test('a file sent in parts restores once, and a missing part is a damaged file', async () => {
    const { file } = await home(roam({ a: SAID }).access).run('export')
    const whole = file as string
    const parts = [whole.slice(0, 200), whole.slice(200, 201), whole.slice(201)]
    const fresh = home()
    await fresh.send(0, 'left from an earlier try')
    for (const [part, content] of parts.entries()) await fresh.send(part, content)
    expect(await fresh.run('restore')).toEqual({ conversations: 1, sessions: 0 } as never)
    const other = home()
    await other.send(0, parts[0]!)
    await expect(other.send(2, parts[2]!)).rejects.toMatchObject({ code: 'invalid' })
    await expect(other.run('restore')).rejects.toMatchObject({ code: 'invalid' })
    await expect(other.run('restore')).rejects.toMatchObject({ code: 'invalid' })
    await expect(other.send(0, 'x'.repeat(33 * 1024 * 1024))).rejects.toThrow()
  })

  test('more messages than a copy holds says so, not that a passphrase is wrong', async () => {
    await expect(home(longChats(60_000)).run('export')).rejects.toMatchObject({ code: 'too_large' })
  })

  test('how a helper of the lead ended comes back in words', async () => {
    const source = home()
    await source.run('restore', (await home(roam({ old: SAID }).access).run('export')).file)
    const { channels, messages } = source.store.homeBackupRows(WORKSPACE, 100)
    const fresh = home()
    fresh.store.insertChannel(channels[0]!)
    const { sequence: _s, version: _v, deleted: _d, ...child } = messages[1]!
    fresh.store.appendMessage({
      ...child,
      bodySealed: null,
      bodyStatus: { kind: 'lead_child', role: 'researcher', state: 'completed' },
    })
    const target = home()
    await target.run('restore', (await fresh.run('export')).file)
    const [kept] = target.store.homeBackupRows(WORKSPACE, 100).messages
    expect(unsealed(kept!.bodySealed)).toBe('Child researcher completed.')
  })

  test('a long answer is kept whole, and a secret across the cut is still redacted', async () => {
    const long = `${'word '.repeat(13_105)}sk-live_abcdefgh1234 ${'tail '.repeat(20_000)}end`
    const source = roam({ a: [{ entry: 1, role: 'assistant', text: long, at: AT }] }, 1)
    const { file } = await home(source.access).run('export')
    const fresh = home()
    await fresh.run('restore', file)
    const whole = fresh.store
      .homeBackupRows(WORKSPACE, 100)
      .messages.map(({ bodySealed }) => unsealed(bodySealed))
    expect(whole.length).toBeGreaterThan(1)
    expect(whole.join('')).toBe(long.replace('sk-live_abcdefgh1234', '[secret redacted]'))
  })

  test('chats Roam cannot read are counted, never silently missing', async () => {
    const source = roam({ a: SAID, b: SAID })
    source.state.off = true
    const { file, omittedChats } = await home(source.access).run('export')
    expect(omittedChats as unknown).toBe(2)
    const fresh = home()
    expect(await fresh.run('restore', file)).toEqual({ conversations: 0, sessions: 0 } as never)
  })

  test('a chat with unfinished work is left out, so that copying it never restarts the work', async () => {
    const asked: unknown[] = []
    const session = {
      call: async (op: string, input: unknown) => {
        asked.push([op, input])
        return (input as { session: string }).session === 'busy'
          ? { error: { code: 'conflict' } }
          : { ok: { excerpts: SAID, next: 9, more: false } }
      },
    }
    const chats = async () => [chat('busy', 'Busy'), chat('idle', 'Idle')]
    const { omittedChats } = await home(roamHistoryOf(() => session, chats)).run('export')
    expect(omittedChats as unknown).toBe(1)
    expect(asked).toEqual([
      ['context.transcript', { session: 'busy', after: 0 }],
      ['context.transcript', { session: 'idle', after: 0 }],
    ])
    const off = roamHistoryOf(() => undefined, chats)
    await expect(off.transcript('idle', 0)).rejects.toThrow('ROAM_OFF')
  })

  test('restored conversations are read history, not news', async () => {
    const { file } = await home(roam({ a: SAID }).access).run('export')
    const fresh = home()
    await fresh.run('restore', file)
    expect(fresh.store.channelReads('a').get('a')).toMatchObject({ unread: 0 })
  })

  test('a restore that stops halfway leaves an empty Home that takes the backup again', async () => {
    const { file } = await home(roam({ a: SAID, b: SAID }).access).run('export')
    const fresh = home()
    const { insertRestoredMessage } = fresh.store
    let written = 0
    fresh.store.insertRestoredMessage = function (message) {
      if ((written += 1) === 4) throw new Error('disk')
      insertRestoredMessage.call(this, message)
    }
    await expect(fresh.run('restore', file)).rejects.toThrow('disk')
    expect(fresh.store.hasHomeBackupData(WORKSPACE)).toBe(false)
    fresh.store.insertRestoredMessage = insertRestoredMessage
    expect(await fresh.run('restore', file)).toEqual({ conversations: 2, sessions: 0 } as never)
  })

  test('a Home that already has Roam chats refuses a restore', async () => {
    const { file } = await home(roam({ a: SAID }).access).run('export')
    expect(home(roam({ c: SAID }).access).run('restore', file)).rejects.toMatchObject({
      code: 'not_empty',
    })
  })
})

describe('Pi Roam chats in the synced session history', () => {
  test('only what was said is sent, once, and a chat that goes on is continued', async () => {
    const source = roam({ 'chat-aaaaaa': [...SAID] })
    const sent: { path: string; text: string }[] = []
    const clock = { ms: AT + 10_000 }
    const publisher = createPiSyncPublisher({
      statePath: join(folder(), 'published.json'),
      sessions: roamSyncSessions({ workspaceId: WORKSPACE, roam: () => source.access }),
      now: () => new Date(clock.ms),
      log: (code) => {
        throw new Error(code)
      },
    })
    const client = {
      putObject: async (_n: string, _i: string, bytes: Uint8Array, put: { path: string }) => {
        sent.push({ path: put.path, text: new TextDecoder().decode(bytes) })
        return { entryId: String(sent.length) }
      },
    }
    const publish = () => publisher.publish(client as never)

    await publish()
    expect(sent).toHaveLength(0)
    clock.ms = AT + 10 * 60_000
    await publish()
    await publish()
    expect(sent.map(({ path }) => path)).toEqual([
      'Octy chat 2026-12-24 2000Z aaaaaa/part 001.json',
    ])
    expect(sent[0]!.text).toContain('walrus')
    expect(sent[0]!.text).not.toContain('sk-live_')
    const first = JSON.parse(sent[0]!.text) as { events: { seq: string; kind: string }[] }
    expect(first.events.map(({ seq, kind }) => `${seq} ${kind}`)).toEqual([
      '1 turn.user_input',
      '7 turn.assistant_message',
      '9 turn.assistant_message',
    ])

    source.said['chat-aaaaaa']!.push({ entry: 20, role: 'user', text: 'one more', at: clock.ms })
    source.state.last = 21
    clock.ms += 10 * 60_000
    await publish()
    expect(sent[1]!.path).toEndWith('/part 002.json')
    expect((JSON.parse(sent[1]!.text) as typeof first).events.map(({ seq }) => seq)).toEqual(['20'])
  })

  test('no Roam on this machine adds nothing', async () => {
    const source = roamSyncSessions({ workspaceId: WORKSPACE, roam: () => undefined })
    expect(await source.sessions()).toEqual([])
  })
})
